package dev.dragonfox.drive.ui

import androidx.compose.runtime.saveable.SaverScope
import dev.dragonfox.drive.protocol.DecorationPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DecorationFormTest {
    @Test fun flatteningIsIndependentOfOtherSettingsAndSurvivesRestoration() {
        val form = DecorationForm(false, "1024", "256", "raw", false)
        assertFalse(form.flat)
        assertFalse(form.policy().active)
        form.flat = true
        val scope = object : SaverScope { override fun canBeSaved(value: Any) = true }
        val restored = with(DecorationForm.saver) { restore(requireNotNull(scope.save(form))) }!!
        assertEquals(DecorationPolicy(flat = true), restored.policy())
        assertTrue(restored.policy().active)
        assertFalse(restored.policy().decoratesBytes)
    }

    @Test fun shareUsesTheActualCarrierSizeAndTracksTheTargetMean() {
        val form = DecorationForm(false, "64", "0", "png", false)
        val formats = listOf("raw", "png", "bmp", "avi", "pdf")
        fun shares() = formats.map(form::dataShare)
        assertEquals(listOf("100%", "≈50.0%", "≈50.0%", "≈50.0%", "≈49.9%"), shares())
        form.dense = true
        assertEquals(listOf("100%", "≈99.9%", ">99.9%", ">99.9%", "≈99.9%"), shares())
        form.shape = true
        assertEquals(listOf("100%", "≈99.7%", "≈99.9%", "≈99.4%", "≈98.1%"), shares())
        form.mean = ""
        assertFalse(form.valid)
        assertEquals(1024, form.previewKiB)
        assertEquals("≈99.9%", form.dataShare("pdf"))
    }

    @Test fun turningEmbeddingOffClearsDenseMode() {
        val form = DecorationForm(true, "1024", "256", "png", true)
        form.selectCarrier("avi")
        assertTrue(form.policy().dense)
        form.selectCarrier("raw")
        assertFalse(form.policy().dense)
        form.selectCarrier("png")
        assertFalse(form.dense)
    }

    @Test fun boundsIncludeTheMeanAndSurviveFormRestoration() {
        val form = DecorationForm(true, "512", "200", "png", true, "512", "1536")
        val expected = DecorationPolicy(true, 512, 200, "png", true, minKiB = 512, maxKiB = 1536)
        assertEquals(expected, form.policy())
        val scope = object : SaverScope { override fun canBeSaved(value: Any) = true }
        val restored = with(DecorationForm.saver) { restore(requireNotNull(scope.save(form))) }!!
        assertEquals(expected, restored.policy())
        restored.mean = "1536"
        assertTrue(restored.valid)
        restored.mean = "1537"
        assertFalse(restored.valid)
        restored.mean = "511"
        assertFalse(restored.valid)
        restored.shape = false
        assertTrue(restored.valid)
        assertFalse(restored.policy().customBounds)
    }

    @Test fun fixedRangeAndNarrowRangesRespectTheSelectedCarrier() {
        val form = DecorationForm(true, "64", "2048", "raw", false, "64", "64")
        assertTrue(form.valid)
        assertEquals(65536, form.policy().sampleTarget(1))
        assertEquals("—", form.dataShare("png"))
        form.selectCarrier("png")
        assertFalse(form.valid)
        form.max = "65"
        assertTrue(form.valid)
        form.selectCarrier("avi")
        assertFalse(form.valid)
        form.max = "66"
        assertTrue(form.valid)
        form.shape = false
        assertEquals(66, form.policy().maxKiB)
    }

    @Test fun invalidBoundsCannotBeSavedUnlessShapingIsDisabled() {
        for ((min, max) in listOf("63" to "4096", "64" to "4097", "700" to "600",
            "" to "1024", "512" to "", "64.5" to "1024", "0" to "2147483648")) {
            val form = DecorationForm(true, "768", "256", "png", true, min, max)
            assertFalse(form.valid)
            form.shape = false
            assertEquals(DecorationPolicy(meanKiB = 768, carrier = "png", dense = true), form.policy())
        }
    }
}
