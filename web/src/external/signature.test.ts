import { expect, it } from "vitest";
import { signS3 } from "./signature";

it("matches curl's AWS SigV4 signer for an encoded path and an empty body", async () => {
  const headers = await signS3("GET", new URL("https://example.test/bucket/folder%20name/file"),
    undefined, "us-east-1", "EXAMPLE", "secret", new Date("2024-05-15T12:34:56Z"));
  expect(headers.Authorization).toBe("AWS4-HMAC-SHA256 Credential=EXAMPLE/20240515/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=691cc4461d530d09d061792bcc2f2c3e43a74a8443fc50ab8693810b26ec5a7c");
  expect(headers["x-amz-date"]).toBe("20240515T123456Z");
});
