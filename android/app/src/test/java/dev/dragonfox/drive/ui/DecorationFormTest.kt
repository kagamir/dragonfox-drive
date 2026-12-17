package dev.dragonfox.drive.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DecorationFormTest {
    @Test fun shareUsesTheActualCarrierSizeAndTracksTheTargetMean() {
        val form = DecorationForm(false, "64", "0", "png", false)
        val formats = listOf("raw", "png", "bmp", "avi", "pdf")
        fun shares() = formats.map(form::dataShare)
        assertEquals(listOf("100%", "≈50.0%", "≈50.0%", "≈50.0%", "≈49.9%"), shares())
        form.dense = true
        assertEquals(listOf("100%", "≈99.9%", ">99.9%", ">99.9%", "≈99.9%"), shares())
        form.shape = true
        assertEquals(listOf("100%", "≈99.7%", "≈99.9%", "≈99.4%", "≈98.0%"), shares())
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
}
