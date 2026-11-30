package dev.dragonfox.drive

import android.graphics.Bitmap
import android.media.ExifInterface
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pinch
import androidx.compose.ui.test.swipeRight
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.dragonfox.drive.gallery.LoadedPhoto
import dev.dragonfox.drive.gallery.PhotoExif
import dev.dragonfox.drive.gallery.PhotoLoader
import dev.dragonfox.drive.protocol.CloudFile
import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.FolderType
import dev.dragonfox.drive.ui.CloudBrowser
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class GalleryScreenTest {
    @get:Rule val screen = createComposeRule()

    @Test fun galleryAndPreviewUseTheSelectedCaptureCreationOrNameOrder() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val album = CloudFolder("album", null, "Travel", FolderType.AUTO)
        val newest = CloudFile("new", album.id, "IMG_19990101_123000.jpg", 10, createdAt = "2025-01-01T00:00:00Z",
            capturedAt = "2025-03-01T00:00:00Z")
        val oldest = CloudFile("old", album.id, "IMG_20990101_123000.jpg", 10, createdAt = "2025-02-01T00:00:00Z",
            capturedAt = "2024-12-01T00:00:00Z")
        val notes = CloudFile("text", album.id, "IMG_20000101_123000.txt", 12, createdAt = "2025-01-15T00:00:00Z")
        screen.setContent {
            MaterialTheme {
                CloudBrowser(listOf(album), listOf(oldest, newest, notes), refresh = {}, changeType = { _, _ -> },
                    loadPhoto = { _, _ -> error("Image unavailable") })
            }
        }
        fun openFirstThenNext(first: CloudFile, second: CloudFile) {
            val index = screen.onNodeWithTag("home-items").fetchSemanticsNode().config[SemanticsProperties.IndexForKey]
            assertTrue(index(first.id) in 0 until index(notes.id))
            assertTrue(index(notes.id) < index(second.id))
            screen.onNodeWithTag("home-row-" + first.id).performClick()
            screen.onNodeWithTag("viewer-position").assertTextEquals(context.getString(R.string.df_media_position, 1, 2))
            screen.onNodeWithTag("viewer-next").performClick()
            screen.onNodeWithTag("viewer-title").assertTextEquals(second.name)
            screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
        }
        fun currentSort(label: Int) = screen.onNodeWithContentDescription(context.getString(R.string.df_sort_files, context.getString(label)))
        currentSort(R.string.df_sort_newest).assertIsDisplayed()
        screen.onNodeWithText(album.name).performClick()
        openFirstThenNext(newest, oldest)
        currentSort(R.string.df_sort_capture_newest).performClick()
        screen.onNodeWithText(context.getString(R.string.df_sort_newest)).performClick()
        openFirstThenNext(oldest, newest)
        currentSort(R.string.df_sort_newest).performClick()
        screen.onNodeWithText(context.getString(R.string.df_sort_name_asc)).performClick()
        openFirstThenNext(newest, oldest)
        screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
        currentSort(R.string.df_sort_newest).assertIsDisplayed()
        screen.onNodeWithText(album.name).performClick()
        currentSort(R.string.df_sort_name_asc).assertIsDisplayed()
    }

    @Test fun openAndSwitchWhileLoadingThenShrinkToOneThirdOfFit() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val first = CloudFile("a", null, "A.jpg", 10)
        val next = CloudFile("b", null, "B.jpg", 10)
        val firstLoad = CompletableDeferred<LoadedPhoto>()
        val nextLoad = CompletableDeferred<LoadedPhoto>()
        screen.setContent {
            MaterialTheme {
                CloudBrowser(emptyList(), listOf(first, next), refresh = {}, changeType = { _, _ -> },
                    loadPhoto = { file, _ -> (if (file.id == first.id) firstLoad else nextLoad).await() })
            }
        }
        val spinner = screen.onNodeWithContentDescription(context.getString(R.string.df_loading_photo))
        screen.onNodeWithTag("home-row-a").performClick()
        screen.onNodeWithTag("viewer-title").assertTextEquals(first.name)
        spinner.assertIsDisplayed()
        screen.onNodeWithTag("viewer-next").performClick()
        val bitmap = Bitmap.createBitmap(60, 60, Bitmap.Config.ARGB_8888).apply { eraseColor(android.graphics.Color.RED) }
        screen.runOnIdle { firstLoad.complete(LoadedPhoto(bitmap, PhotoExif())) }
        screen.onNodeWithTag("viewer-title").assertTextEquals(next.name)
        spinner.assertIsDisplayed()
        screen.runOnIdle { nextLoad.complete(LoadedPhoto(bitmap, PhotoExif())) }
        val stage = screen.onNodeWithTag("viewer-photo-stage")
        stage.assertIsDisplayed()
        spinner.assertDoesNotExist()

        stage.performTouchInput {
            val outer = Offset(width * .32f, 0f)
            val inner = outer * .1f
            pinch(center - outer, center - inner, center + outer, center + inner)
        }
        stage.performTouchInput { swipeRight() }
        screen.onNodeWithTag("viewer-title").assertTextEquals(next.name)
        fun assertFittedFraction(fraction: Float) {
            val pixels = stage.captureToImage().toPixelMap()
            val redWidth = (0 until pixels.width).count { pixels[it, pixels.height / 2].red > .9f }
            assertEquals(minOf(pixels.width, pixels.height) * fraction, redWidth.toFloat(), 3f)
        }
        assertFittedFraction(1f / 3f)
        screen.onNodeWithContentDescription(context.getString(R.string.df_fit_photo)).performClick()
        assertFittedFraction(1f)
    }

    @Test fun openEncryptedPhotoAndChangeItsFolderType() {
        val server = InstrumentationRegistry.getArguments().getString("syncServer")
        assumeNotNull(server)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val username = "gallery" + UUID.randomUUID().toString().take(8)
        val password = UUID.randomUUID().toString()
        val api = DriveClient.register(requireNotNull(server), username, password) {}
        val loader = PhotoLoader(context, api)
        val album = api.createFolder(null, "Field photographs")
        val work = File(context.cacheDir, username).apply { mkdirs() }
        fun waitText(value: String) = screen.waitUntil(30_000) {
            screen.onAllNodesWithText(value).fetchSemanticsNodes().isNotEmpty()
        }

        try {
            val photo = File(work, "Lake.jpg")
            val bitmap = Bitmap.createBitmap(40, 30, Bitmap.Config.ARGB_8888)
            try {
                bitmap.eraseColor(android.graphics.Color.BLUE)
                photo.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it)) }
            } finally { bitmap.recycle() }
            ExifInterface(photo.path).apply {
                setAttribute(ExifInterface.TAG_MODEL, "DragonFox test camera")
                setAttribute(ExifInterface.TAG_DATETIME_ORIGINAL, "2026:11:29 12:02:36")
                setAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL, "+08:00")
                setAttribute(ExifInterface.TAG_SUBSEC_TIME_ORIGINAL, "456")
                saveAttributes()
            }
            val uploaded = api.upload(album.id, photo, "image/jpeg") {}
            assertEquals("2026-11-29T04:02:36.456Z", uploaded.capturedAt)
            assertEquals(uploaded.capturedAt, api.listFiles().single { it.id == uploaded.id }.capturedAt)
            screen.setContent {
                var folders by remember { mutableStateOf<List<CloudFolder>>(emptyList()) }
                var files by remember { mutableStateOf<List<CloudFile>>(emptyList()) }
                MaterialTheme {
                    CloudBrowser(folders, files, refresh = {
                        val listing = withContext(Dispatchers.IO) { api.listFolders() to api.listFiles() }
                        folders = listing.first
                        files = listing.second
                    }, changeType = { id, type ->
                        folders = withContext(Dispatchers.IO) { api.setFolderType(id, type); api.listFolders() }
                    }, loadPhoto = loader::load, onExit = {})
                }
            }
            waitText(album.name)
            screen.onNodeWithText(album.name).performClick()
            screen.waitUntil(30_000) { screen.onAllNodesWithContentDescription(photo.name).fetchSemanticsNodes().isNotEmpty() }
            screen.onNodeWithContentDescription(photo.name).performClick()
            screen.onNodeWithContentDescription(context.getString(R.string.df_camera_info)).performClick()
            waitText("DragonFox test camera")
            screen.onNodeWithText("DragonFox test camera").assertIsDisplayed()

            screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
            screen.onNodeWithContentDescription(context.getString(R.string.df_folder_display)).performClick()
            screen.onNodeWithText(context.getString(R.string.df_folder_normal)).performClick()
            waitText(photo.name)
            val otherSession = DriveClient.login(requireNotNull(server), username, password) {}
            try { assertEquals(FolderType.NORMAL, otherSession.listFolders().single().type) }
            finally { otherSession.logout() }
        } finally {
            work.deleteRecursively()
            api.logout()
        }
    }
}
