package dev.dragonfox.drive.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource as label
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.Decoration
import dev.dragonfox.drive.protocol.DecorationPolicy
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlin.math.exp

/** Keep incomplete numeric edits separate from the validated wire policy. */
internal class DecorationForm(
    shape: Boolean, mean: String, std: String, carrier: String, dense: Boolean,
    min: String = "64", max: String = "4096", flat: Boolean = false,
) {
    var flat by mutableStateOf(flat)
    var shape by mutableStateOf(shape)
    var mean by mutableStateOf(mean)
    var std by mutableStateOf(std)
    var min by mutableStateOf(min)
    var max by mutableStateOf(max)
    var carrier by mutableStateOf(carrier)
        private set
    var dense by mutableStateOf(dense)

    val minValue get() = min.toIntOrNull()?.takeIf { it in 64..4096 }
    val maxValue get() = max.toIntOrNull()?.takeIf { it in 64..4096 }
    val bounds: IntRange? get() {
        val lower = minValue ?: return null
        val upper = maxValue ?: return null
        return (lower..upper).takeUnless { it.isEmpty() }
    }
    val meanValue get() = mean.toIntOrNull()?.takeIf { it in (bounds ?: 64..4096) }
    val stdValue get() = std.toIntOrNull()?.takeIf { it in 0..2048 }
    val valid get() = !shape || (meanValue != null && stdValue != null &&
        bounds?.let { DecorationPolicy.fitsBounds(carrier, it.first, it.last) } == true)
    val previewKiB get() = if (shape) meanValue ?: 1024 else 1024

    fun selectCarrier(value: String) {
        carrier = value
        if (value == "raw") dense = false
    }

    fun dataShare(value: String): String {
        if (value == "raw") return "100%"
        var target = previewKiB * 1024
        val range = bounds
        if (shape && range != null && meanValue != null) {
            val first = DecorationPolicy.minimumTarget(value, range.first, range.last) ?: return "—"
            target = maxOf(target, first)
        }
        val geometry = Decoration.geometry(value, target, dense)
        val percent = 100.0 * geometry.capacity / geometry.size
        // Leave 100% for the format without any container overhead.
        return if (percent >= 99.95) ">99.9%" else "≈%.1f%%".format(Locale.ROOT, percent)
    }

    fun policy(): DecorationPolicy {
        require(valid)
        // Incomplete edits to hidden fields must not block disabling shaping.
        val range = bounds?.takeIf { meanValue != null } ?: 64..4096
        return DecorationPolicy(shape, meanValue ?: 1024, stdValue ?: 256, carrier, dense,
            minKiB = range.first, maxKiB = range.last, flat = flat)
    }

    companion object {
        val saver = listSaver<DecorationForm, Any>(
            save = { listOf(it.shape, it.mean, it.std, it.carrier, it.dense, it.min, it.max, it.flat) },
            restore = { DecorationForm(it[0] as Boolean, it[1] as String, it[2] as String, it[3] as String,
                it.getOrNull(4) == true, it.getOrNull(5) as? String ?: "64", it.getOrNull(6) as? String ?: "4096",
                it.getOrNull(7) == true) },
        )
    }
}

@Composable
internal fun rememberDecorationForm(policy: DecorationPolicy, vararg keys: Any): DecorationForm =
    rememberSaveable(*keys, saver = DecorationForm.saver) {
        DecorationForm(policy.shape, policy.meanKiB.toString(), policy.stdKiB.toString(), policy.carrier, policy.dense,
            policy.minKiB.toString(), policy.maxKiB.toString(), policy.flat)
    }

@Composable
internal fun StorageDecorationScreen(model: DriveModel, close: () -> Unit) {
    var policy by remember { mutableStateOf<DecorationPolicy?>(null) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var retry by remember { mutableIntStateOf(0) }
    val fallback = label(R.string.df_request_failed)
    val scope = rememberCoroutineScope()
    LaunchedEffect(retry) {
        error = null
        try { policy = model.storageDecoration() }
        catch (e: CancellationException) { throw e }
        catch (e: Exception) { error = e.localizedMessage ?: fallback }
    }
    val back = { if (!saving) close() }
    BackHandler(onBack = back)
    Column(Modifier.fillMaxSize().imePadding()) {
        HomeHeader(label(R.string.storage_local), back) {}
        if (saving || (policy == null && error == null)) LinearProgressIndicator(Modifier.fillMaxWidth())
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            policy?.let {
                val form = rememberDecorationForm(it)
                DecorationFields(form, enabled = !saving)
                Button(enabled = !saving && form.valid, modifier = Modifier.fillMaxWidth(), onClick = {
                    saving = true
                    error = null
                    scope.launch {
                        try {
                            model.storageDecoration(form.policy())
                            close()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.localizedMessage ?: fallback
                        } finally {
                            saving = false
                        }
                    }
                }) { Text(label(R.string.storage_save)) }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (policy == null && error != null) TextButton(onClick = { retry++ }) { Text(label(R.string.df_retry)) }
        }
    }
}

@Composable
@OptIn(ExperimentalLayoutApi::class)
internal fun DecorationFields(form: DecorationForm, enabled: Boolean) {
    Text(label(R.string.storage_title), style = MaterialTheme.typography.titleMedium)
    Text(label(R.string.storage_scope), style = MaterialTheme.typography.bodySmall)
    Row(Modifier.fillMaxWidth().toggleable(value = form.flat, enabled = enabled, role = Role.Switch,
        onValueChange = { form.flat = it }), verticalAlignment = Alignment.CenterVertically) {
        Text(label(R.string.storage_flat), Modifier.weight(1f))
        Switch(checked = form.flat, enabled = enabled, onCheckedChange = null)
    }
    Text(label(R.string.storage_flat_hint), style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant)
    Row(Modifier.fillMaxWidth().toggleable(value = form.shape, enabled = enabled, role = Role.Switch,
        onValueChange = { form.shape = it }), verticalAlignment = Alignment.CenterVertically) {
        Text(label(R.string.storage_shape), Modifier.weight(1f))
        Switch(checked = form.shape, enabled = enabled, onCheckedChange = null)
    }
    if (form.shape) {
        val bounds = form.bounds
        val reversed = form.minValue != null && form.maxValue != null && bounds == null
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SizeField(R.string.storage_min, form.min, enabled, reversed || form.minValue == null, "64–4096") { form.min = it }
            SizeField(R.string.storage_max, form.max, enabled, reversed || form.maxValue == null, "64–4096") { form.max = it }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val meanHint = bounds?.let { "${it.first}–${it.last}" } ?: "64–4096"
            SizeField(R.string.storage_mean, form.mean, enabled, form.meanValue == null, meanHint) { form.mean = it }
            SizeField(R.string.storage_std, form.std, enabled, form.stdValue == null, "0–2048") { form.std = it }
        }
        if (form.valid) {
            DistributionPreview(form.policy())
        } else {
            val error = when {
                bounds == null -> R.string.storage_bounds_invalid
                form.meanValue == null -> R.string.storage_mean_invalid
                form.stdValue == null -> R.string.storage_std_invalid
                else -> R.string.storage_bounds_narrow
            }
            Text(label(error), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
    }
    Text(label(R.string.storage_carrier), style = MaterialTheme.typography.titleSmall)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (carrier in listOf("raw", "png", "bmp", "avi", "pdf")) {
            FilterChip(selected = form.carrier == carrier, enabled = enabled, onClick = { form.selectCarrier(carrier) },
                label = {
                    Column(Modifier.widthIn(min = 60.dp).padding(vertical = 6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(if (carrier == "raw") label(R.string.storage_none) else carrier.uppercase())
                        Text(form.dataShare(carrier), style = MaterialTheme.typography.labelMedium)
                    }
                })
        }
    }
    Text(label(R.string.storage_data_share, form.previewKiB), style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (form.carrier != "raw") {
        Row(Modifier.fillMaxWidth().toggleable(value = form.dense, enabled = enabled, role = Role.Switch,
            onValueChange = { form.dense = it }), verticalAlignment = Alignment.CenterVertically) {
            Text(label(R.string.storage_dense), Modifier.weight(1f))
            Switch(checked = form.dense, enabled = enabled, onCheckedChange = null)
        }
        Text(label(R.string.storage_dense_hint), style = MaterialTheme.typography.bodySmall)
        Text(label(R.string.storage_media), style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun RowScope.SizeField(title: Int, value: String, enabled: Boolean, invalid: Boolean, hint: String,
    change: (String) -> Unit) {
    OutlinedTextField(value, change, Modifier.weight(1f).testTag("storage-field-$title"),
        enabled = enabled, singleLine = true, isError = invalid,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        label = { Text(label(title)) }, supportingText = { Text("$hint KiB") })
}

@Composable
private fun DistributionPreview(policy: DecorationPolicy) {
    val color = MaterialTheme.colorScheme.primary
    val axis = MaterialTheme.colorScheme.outlineVariant
    val span = policy.maxKiB - policy.minKiB
    val fixed = span == 0 || policy.stdKiB == 0
    Canvas(Modifier.fillMaxWidth().height(88.dp).padding(horizontal = 2.dp, vertical = 4.dp)) {
        val h = size.height
        val w = size.width
        drawLine(axis, Offset(0f, h), Offset(w, h), 1.dp.toPx())
        fun x(kib: Float) = if (span == 0) w / 2 else w * (kib - policy.minKiB) / span
        val center = x(policy.meanKiB.toFloat())
        drawLine(color.copy(alpha = if (fixed) 1f else 0.35f), Offset(center, h), Offset(center, 0f), 2.dp.toPx())
        if (!fixed) {
            val path = Path()
            val start = maxOf(policy.minKiB, policy.meanKiB - 5 * policy.stdKiB)
            val end = minOf(policy.maxKiB, policy.meanKiB + 5 * policy.stdKiB)
            for (i in 0..256) {
                val value = start + i * (end - start) / 256f
                val z = (value - policy.meanKiB) / policy.stdKiB
                val y = h * (1f - exp(-0.5f * z * z))
                if (i == 0) path.moveTo(x(value), y) else path.lineTo(x(value), y)
            }
            drawPath(path, color, style = Stroke(2.dp.toPx()))
            path.lineTo(x(end.toFloat()), h)
            path.lineTo(x(start.toFloat()), h)
            path.close()
            drawPath(path, color.copy(alpha = 0.12f))
        }
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (span == 0) Arrangement.Center else Arrangement.SpaceBetween) {
        Text("${policy.minKiB} KiB", style = MaterialTheme.typography.labelSmall)
        if (span != 0) Text("${policy.maxKiB} KiB", style = MaterialTheme.typography.labelSmall)
    }
    Text(if (fixed) label(R.string.storage_fixed, policy.meanKiB)
        else label(R.string.storage_curve, policy.minKiB, policy.maxKiB),
        style = MaterialTheme.typography.bodySmall)
}
