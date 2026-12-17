package dev.dragonfox.drive.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.res.stringResource as label
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.DecorationPolicy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlin.math.exp

/** Keep incomplete numeric edits separate from the validated wire policy. */
internal class DecorationForm(shape: Boolean, mean: String, std: String, carrier: String) {
    var shape by mutableStateOf(shape)
    var mean by mutableStateOf(mean)
    var std by mutableStateOf(std)
    var carrier by mutableStateOf(carrier)

    val meanValue get() = mean.toIntOrNull()?.takeIf { it in 64..4096 }
    val stdValue get() = std.toIntOrNull()?.takeIf { it in 0..2048 }
    val valid get() = !shape || (meanValue != null && stdValue != null)

    fun policy(): DecorationPolicy {
        require(valid)
        return DecorationPolicy(shape, meanValue ?: 1024, stdValue ?: 256, carrier)
    }

    companion object {
        val saver = listSaver<DecorationForm, Any>(
            save = { listOf(it.shape, it.mean, it.std, it.carrier) },
            restore = { DecorationForm(it[0] as Boolean, it[1] as String, it[2] as String, it[3] as String) },
        )
    }
}

@Composable
internal fun rememberDecorationForm(policy: DecorationPolicy, vararg keys: Any): DecorationForm =
    rememberSaveable(*keys, saver = DecorationForm.saver) {
        DecorationForm(policy.shape, policy.meanKiB.toString(), policy.stdKiB.toString(), policy.carrier)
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
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label(R.string.storage_shape), Modifier.weight(1f))
        Switch(checked = form.shape, enabled = enabled, onCheckedChange = { form.shape = it })
    }
    if (form.shape) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val keyboard = KeyboardOptions(keyboardType = KeyboardType.Number)
            OutlinedTextField(form.mean, { form.mean = it }, Modifier.weight(1f), singleLine = true, enabled = enabled,
                keyboardOptions = keyboard, label = { Text(label(R.string.storage_mean)) },
                isError = form.meanValue == null, supportingText = { Text("64–4096 KiB") })
            OutlinedTextField(form.std, { form.std = it }, Modifier.weight(1f), singleLine = true, enabled = enabled,
                keyboardOptions = keyboard, label = { Text(label(R.string.storage_std)) },
                isError = form.stdValue == null, supportingText = { Text("0–2048 KiB") })
        }
        if (form.valid) DistributionPreview(form.policy())
        Text(label(R.string.storage_curve), style = MaterialTheme.typography.bodySmall)
    }
    Text(label(R.string.storage_carrier), style = MaterialTheme.typography.titleSmall)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (carrier in listOf("raw", "png", "bmp", "avi", "pdf")) {
            FilterChip(selected = form.carrier == carrier, enabled = enabled, onClick = { form.carrier = carrier },
                label = { Text(if (carrier == "raw") label(R.string.storage_none) else carrier.uppercase()) })
        }
    }
    if (form.carrier != "raw") Text(label(R.string.storage_media), style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun DistributionPreview(policy: DecorationPolicy) {
    val color = MaterialTheme.colorScheme.primary
    val axis = MaterialTheme.colorScheme.outlineVariant
    Canvas(Modifier.fillMaxWidth().height(88.dp).padding(horizontal = 2.dp, vertical = 4.dp)) {
        val h = size.height
        val w = size.width
        drawLine(axis, Offset(0f, h), Offset(w, h), 1.dp.toPx())
        val center = w * (policy.meanKiB - 64) / 4032f
        drawLine(color.copy(alpha = if (policy.stdKiB == 0) 1f else 0.35f), Offset(center, h), Offset(center, 0f), 2.dp.toPx())
        if (policy.stdKiB > 0) {
            val path = Path()
            val start = maxOf(64, policy.meanKiB - 5 * policy.stdKiB)
            val end = minOf(4096, policy.meanKiB + 5 * policy.stdKiB)
            for (i in 0..256) {
                val value = start + i * (end - start) / 256f
                val z = (value - policy.meanKiB) / policy.stdKiB
                val x = w * (value - 64) / 4032f
                val y = h * (1f - exp(-0.5f * z * z))
                if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            drawPath(path, color, style = Stroke(2.dp.toPx()))
            path.lineTo(w * (end - 64) / 4032f, h)
            path.lineTo(w * (start - 64) / 4032f, h)
            path.close()
            drawPath(path, color.copy(alpha = 0.12f))
        }
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text("64 KiB", style = MaterialTheme.typography.labelSmall)
        Text("4096 KiB", style = MaterialTheme.typography.labelSmall)
    }
}
