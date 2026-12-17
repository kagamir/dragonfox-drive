//! Authenticated relay for opaque WebDAV/S3 chunk objects. A connection's
//! catalog is encrypted, so validate every supplied destination at dial time.
use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::{to_bytes, Body},
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use futures::TryStreamExt;
use http_body_util::{BodyExt, Limited};
use ipnet::IpNet;
use once_cell::sync::Lazy;
use percent_encoding::percent_decode_str;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use url::{Host, Url};

use crate::{auth::AuthUser, error::ApiError, state::AppState};

const MAX_OBJECT: usize = 4 * 1024 * 1024 + 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/external-libraries/:id/object",
        get(relay).put(relay).delete(relay),
    )
}

// Special-purpose networks, including transition mechanisms that can reach
// IPv4 via an IPv6 destination, and Azure's platform virtual address.
static EXCLUDED: Lazy<Vec<IpNet>> = Lazy::new(|| {
    [
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.31.196.0/24",
        "192.52.193.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "192.175.48.0/24",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "168.63.129.16/32",
        "2001::/23",
        "2001:db8::/32",
        "2002::/16",
        "2620:4f:8000::/48",
        "3fff::/20",
    ]
    .iter()
    .map(|s| s.parse().expect("constant IP network"))
    .collect()
});

fn public_ip(addr: IpAddr) -> bool {
    if let IpAddr::V6(v6) = addr {
        // Only currently allocated global unicast address space (2000::/3).
        if v6.segments()[0] & 0xe000 != 0x2000 {
            return false;
        }
    }
    !EXCLUDED.iter().any(|net| net.contains(&addr))
}

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addrs: Vec<SocketAddr> =
                tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if addrs.is_empty() || addrs.iter().any(|addr| !public_ip(addr.ip())) {
                return Err(io::Error::other("unsupported storage address").into());
            }
            // Hyper connects to these exact addresses; no second DNS lookup.
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

static CLIENT: Lazy<Result<reqwest::Client, reqwest::Error>> = Lazy::new(|| {
    reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .dns_resolver(Arc::new(PublicDns))
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(4)
        .build()
});

// Only the canonical generated suffixes may pass the relay. Derive the PUT
// content type from that suffix instead of forwarding arbitrary client headers.
fn object_type(name: &str) -> Option<(&str, &'static str)> {
    match name.split_once('.') {
        None => Some((name, "application/octet-stream")),
        Some((stem, "png")) => Some((stem, "image/png")),
        Some((stem, "bmp")) => Some((stem, "image/bmp")),
        Some((stem, "avi")) => Some((stem, "video/x-msvideo")),
        Some((stem, "pdf")) => Some((stem, "application/pdf")),
        _ => None,
    }
}

fn valid_object_name(name: &str) -> bool {
    let Some((name, _)) = object_type(name) else {
        return false;
    };
    let Some((file_id, index)) = name.strip_prefix("dfx-").and_then(|s| s.split_once('-')) else {
        return false;
    };
    file_id.len() == 32
        && file_id
            .bytes()
            .all(|c| matches!(c, b'a'..=b'f' | b'0'..=b'9'))
        && (index == "0" || !index.starts_with('0'))
        && index.bytes().all(|c| c.is_ascii_digit())
        && index.parse::<u32>().is_ok()
}

fn valid_storage_path(url: &Url) -> bool {
    let Some(mut parts) = url.path_segments() else {
        return false;
    };
    if !parts.next_back().is_some_and(valid_object_name) {
        return false;
    }
    parts.all(|part| {
        percent_decode_str(part).decode_utf8().is_ok_and(|s| {
            !s.is_empty()
                && s != "."
                && s != ".."
                && !s.contains(['/', '\\'])
                && !s.bytes().any(|c| c.is_ascii_control())
        })
    })
}

fn target_url(headers: &HeaderMap) -> Result<Url, ApiError> {
    let invalid = || ApiError::BadRequest("expected an HTTPS storage object URL".into());
    let target = headers
        .get("x-df-target")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(invalid)?;
    let url = Url::parse(target).map_err(|_| invalid())?;
    if target != url.as_str()
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !valid_storage_path(&url)
    {
        return Err(invalid());
    }
    // Numeric hosts skip the DNS resolver, including alternative textual forms
    // that URL parsing normalizes to an IPv4/IPv6 address.
    let allowed = match url.host() {
        Some(Host::Ipv4(addr)) => public_ip(addr.into()),
        Some(Host::Ipv6(addr)) => public_ip(addr.into()),
        Some(Host::Domain(_)) => true,
        None => false,
    };
    if !allowed {
        return Err(invalid());
    }
    Ok(url)
}

fn storage_headers(input: &HeaderMap) -> Result<HeaderMap, ApiError> {
    let mut output = HeaderMap::new();
    if let Some(auth) = input.get("x-df-authorization") {
        let value = auth.to_str().unwrap_or_default();
        if !value.starts_with("Basic ") && !value.starts_with("AWS4-HMAC-SHA256 ") {
            return Err(ApiError::BadRequest(
                "unsupported storage authorization".into(),
            ));
        }
        let mut auth = auth.clone();
        auth.set_sensitive(true);
        output.insert(header::AUTHORIZATION, auth);
    }
    for name in ["x-amz-date", "x-amz-content-sha256"] {
        if let Some(value) = input.get(name) {
            output.insert(name, value.clone());
        }
    }
    Ok(output)
}

fn upstream_error() -> Response {
    // Never return storage-origin response headers, error documents or URLs.
    (StatusCode::BAD_GATEWAY, "External storage request failed").into_response()
}

async fn relay(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    request: Request,
) -> Result<Response, ApiError> {
    let method = request.method().clone();
    if !matches!(method, Method::GET | Method::PUT | Method::DELETE) {
        return Ok(StatusCode::METHOD_NOT_ALLOWED.into_response());
    }
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM external_libraries \
         WHERE user_id = ? AND id = ? AND ciphertext IS NOT NULL)",
    )
    .bind(&user.user_id)
    .bind(&id)
    .fetch_one(&state.db)
    .await?;
    if !exists {
        return Err(ApiError::NotFound);
    }

    let url = target_url(request.headers())?;
    let Ok(client) = CLIENT.as_ref() else {
        return Ok(upstream_error());
    };
    let max = MAX_OBJECT
        .min(usize::try_from(state.settings.limits.max_chunk_bytes).unwrap_or(usize::MAX));
    forward(client, url, request, max).await
}

async fn forward(
    client: &reqwest::Client,
    url: Url,
    request: Request,
    max: usize,
) -> Result<Response, ApiError> {
    let method = request.method().clone();
    let mime = url
        .path_segments()
        .and_then(|mut parts| parts.next_back())
        .and_then(object_type)
        .map(|(_, mime)| mime)
        .ok_or_else(|| ApiError::BadRequest("invalid object type".into()))?;
    let mut upstream = client
        .request(method.clone(), url)
        .headers(storage_headers(request.headers())?);

    if method == Method::PUT {
        upstream = upstream.header(header::CONTENT_TYPE, mime);
        if let Some(length) = request.headers().get(header::CONTENT_LENGTH) {
            let length = length
                .to_str()
                .ok()
                .and_then(|s| s.parse::<usize>().ok())
                .ok_or_else(|| ApiError::BadRequest("invalid object length".into()))?;
            if length > max {
                return Err(ApiError::PayloadTooLarge);
            }
            if length < 16 {
                return Err(ApiError::BadRequest("incomplete encrypted object".into()));
            }
            let data = Limited::new(request.into_body(), length).into_data_stream();
            upstream = upstream
                .header(header::CONTENT_LENGTH, length)
                .body(reqwest::Body::wrap_stream(data));
        } else {
            // Some inbound HTTP/2 clients omit the length. S3 PutObject needs
            // a length, so buffer at most one encrypted chunk in that case.
            let bytes = tokio::time::timeout(REQUEST_TIMEOUT, to_bytes(request.into_body(), max))
                .await
                .map_err(|_| ApiError::BadRequest("object upload timed out".into()))?
                .map_err(|_| ApiError::PayloadTooLarge)?;
            if bytes.len() < 16 {
                return Err(ApiError::BadRequest("incomplete encrypted object".into()));
            }
            upstream = upstream.body(bytes);
        }
    }
    let Ok(remote) = upstream.send().await else {
        return Ok(upstream_error());
    };
    if remote.status() == StatusCode::NOT_FOUND {
        return Err(ApiError::NotFound);
    }
    if method != Method::GET {
        return Ok(match remote.status() {
            StatusCode::OK | StatusCode::CREATED | StatusCode::NO_CONTENT => {
                StatusCode::NO_CONTENT.into_response()
            }
            _ => upstream_error(),
        });
    }
    if remote.status() != StatusCode::OK
        || remote
            .content_length()
            .is_some_and(|n| n > MAX_OBJECT as u64)
    {
        return Ok(upstream_error());
    }
    let data = remote
        .bytes_stream()
        .map_err(|_| io::Error::other("storage transfer interrupted"));
    let mut response = Response::new(Body::new(Limited::new(Body::from_stream(data), MAX_OBJECT)));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_and_transition_addresses_are_excluded() {
        for addr in [
            "0.0.0.0",
            "10.1.2.3",
            "100.127.0.1",
            "127.1.2.3",
            "169.254.169.254",
            "172.31.2.3",
            "192.168.4.5",
            "168.63.129.16",
            "198.19.2.3",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "2002:7f00:1::",
            "2001:db8::1",
            "fd00::1",
            "fe80::1",
            "ff02::1",
        ] {
            assert!(!public_ip(addr.parse().unwrap()), "{addr}");
        }
        for addr in ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"] {
            assert!(public_ip(addr.parse().unwrap()), "{addr}");
        }
    }

    #[test]
    fn only_canonical_opaque_objects_on_https_are_allowed() {
        let file_id = "a0123456789bcdef0123456789abcdef";
        let name = format!("dfx-{file_id}-0");
        assert!(valid_object_name(&format!("dfx-{file_id}-4294967295")));
        for ext in ["bmp", "png", "avi", "pdf"] {
            assert!(valid_object_name(&format!("{name}.{ext}")));
        }
        for ext in ["", "jpg", "PDF", "pdf.exe", "bmp/0", "%2epdf", "avi.avi"] {
            assert!(!valid_object_name(&format!("{name}.{ext}")));
        }
        for index in ["", "00", "+1", "1/2", "4294967296"] {
            assert!(!valid_object_name(&format!("dfx-{file_id}-{index}")));
        }
        let parse = |s: String| {
            let mut headers = HeaderMap::new();
            headers.insert("x-df-target", HeaderValue::from_str(&s).unwrap());
            target_url(&headers)
        };
        assert!(parse(format!("https://storage.example:8443/collection/{name}")).is_ok());
        for s in [
            format!("http://storage.example/{name}"),
            format!("https://user:pass@storage.example/{name}"),
            format!("https://@storage.example/{name}"),
            format!("https://storage.example/private/%2e%2e/{name}"),
            format!("https://storage.example/private%2Fprefix/{name}"),
            format!("https://storage.example/private%00/{name}"),
            format!("https://0177.0.0.1/{name}"),
            format!("https://[::ffff:7f00:1]/{name}"),
            format!("https://storage.example/{name}?overwrite=true"),
            format!("https://storage.example/{name}#frag"),
            format!("https://storage.example/{name}%2Fsecret"),
            "https://storage.example/private/file".into(),
        ] {
            assert!(parse(s).is_err());
        }
    }

    #[tokio::test]
    async fn transfers_objects_and_isolates_upstream_responses() {
        use axum::body::{to_bytes, Bytes};
        use axum::routing::put;

        // The test exercises forwarding at a local HTTP origin; the route
        // validates external destinations and selects the HTTPS-only client.
        let cipher = vec![0xab; 4096];
        let origin = Router::new()
            .route(
                "/object.pdf",
                put(|headers: HeaderMap, _: Bytes| async move {
                    assert_eq!(headers[header::CONTENT_TYPE], "application/pdf");
                    StatusCode::CREATED
                }),
            )
            .route(
                "/object",
                put(|headers: HeaderMap, data: Bytes| async move {
                    assert_eq!(headers[header::AUTHORIZATION], "Basic cGFzczpwYXNz");
                    assert_eq!(headers[header::CONTENT_LENGTH], "4096");
                    assert!(!headers.contains_key(header::COOKIE));
                    assert!(!headers.contains_key("x-df-authorization"));
                    assert_eq!(data.as_ref(), vec![0xab; 4096].as_slice());
                    StatusCode::CREATED
                })
                .get(|| async {
                    (
                        [
                            (header::CONTENT_TYPE, "text/html"),
                            (header::SET_COOKIE, "untrusted=1"),
                        ],
                        vec![0xab; 4096],
                    )
                })
                .delete(|| async { StatusCode::NO_CONTENT }),
            )
            .route(
                "/redirect",
                get(|| async { axum::response::Redirect::temporary("/object") }),
            )
            .route("/credentials", get(|| async { StatusCode::UNAUTHORIZED }))
            .route(
                "/large",
                get(|| async {
                    Body::from_stream(futures::stream::iter(vec![
                        Ok::<_, io::Error>(Bytes::from(vec![0xab; MAX_OBJECT])),
                        Ok(Bytes::from_static(b"extra")),
                    ]))
                }),
            );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, origin).await.unwrap() });
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let url = |path: &str| Url::parse(&format!("http://{address}/{path}")).unwrap();
        let empty = || Request::new(Body::empty());

        // Both Content-Length and lengthless browser/proxy uploads must work.
        let document = Request::builder()
            .method(Method::PUT)
            .header(header::CONTENT_TYPE, "text/html")
            .body(Body::from(cipher.clone()))
            .unwrap();
        let result = forward(&client, url("object.pdf"), document, MAX_OBJECT)
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::NO_CONTENT);
        for length in [Some("4096"), None] {
            let mut put = Request::builder()
                .method(Method::PUT)
                .header(header::AUTHORIZATION, "Bearer drive-session")
                .header(header::COOKIE, "drive=secret")
                .header("x-df-authorization", "Basic cGFzczpwYXNz");
            if let Some(length) = length {
                put = put.header(header::CONTENT_LENGTH, length);
            }
            let result = forward(
                &client,
                url("object"),
                put.body(Body::from(cipher.clone())).unwrap(),
                MAX_OBJECT,
            )
            .await
            .unwrap();
            assert_eq!(result.status(), StatusCode::NO_CONTENT);
        }
        let get = forward(&client, url("object"), empty(), MAX_OBJECT)
            .await
            .unwrap();
        assert_eq!(get.status(), StatusCode::OK);
        assert_eq!(
            get.headers()[header::CONTENT_TYPE],
            "application/octet-stream"
        );
        assert!(!get.headers().contains_key(header::SET_COOKIE));
        assert_eq!(
            to_bytes(get.into_body(), MAX_OBJECT)
                .await
                .unwrap()
                .as_ref(),
            cipher.as_slice()
        );
        let delete = Request::builder()
            .method(Method::DELETE)
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            forward(&client, url("object"), delete, MAX_OBJECT)
                .await
                .unwrap()
                .status(),
            StatusCode::NO_CONTENT
        );
        for path in ["credentials", "redirect"] {
            assert_eq!(
                forward(&client, url(path), empty(), MAX_OBJECT)
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_GATEWAY
            );
        }
        assert!(matches!(
            forward(&client, url("missing"), empty(), MAX_OBJECT).await,
            Err(ApiError::NotFound)
        ));
        let large = forward(&client, url("large"), empty(), MAX_OBJECT)
            .await
            .unwrap();
        assert!(to_bytes(large.into_body(), MAX_OBJECT + 16).await.is_err());
        server.abort();
    }

    #[test]
    fn forwards_only_storage_credentials_and_signature_fields() {
        let headers = HeaderMap::from_iter([
            (
                header::AUTHORIZATION,
                HeaderValue::from_static("Bearer drive-session"),
            ),
            (header::COOKIE, HeaderValue::from_static("sid=drive-cookie")),
            (header::HOST, HeaderValue::from_static("wrong.example")),
        ]);
        assert!(storage_headers(&headers).unwrap().is_empty());
        let mut headers = headers;
        headers.insert(
            "x-df-authorization",
            HeaderValue::from_static("Basic cGFzczpwYXNz"),
        );
        headers.insert("x-amz-date", HeaderValue::from_static("20261201T000000Z"));
        headers.insert("x-amz-content-sha256", HeaderValue::from_static("digest"));
        let result = storage_headers(&headers).unwrap();
        assert_eq!(result.len(), 3);
        assert_eq!(result[header::AUTHORIZATION], "Basic cGFzczpwYXNz");
        assert!(result[header::AUTHORIZATION].is_sensitive());
        headers.insert(
            "x-df-authorization",
            HeaderValue::from_static("Bearer drive-session"),
        );
        assert!(storage_headers(&headers).is_err());
    }
}
