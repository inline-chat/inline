package chat.inline.android

import java.io.File
import java.nio.file.Files as Disk
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Test

class FilesTest {
    @Test fun `a file is kept whole or not at all`() {
        val folder = Disk.createTempDirectory("files").toFile()
        try {
            val from = File(folder, "from").apply { writeText("all of it") }; val to = File(folder, "a/to"); assertTrue(Files.put(from, to)); assertEquals("all of it", to.readText()); assertEquals(listOf("to"), to.parentFile!!.list()!!.toList())
            assertFalse(Files.put(File(folder, "nothing"), File(folder, "b/to"))); assertEquals(emptyList(), File(folder, "b").list()!!.toList())
        } finally { folder.deleteRecursively() }
    }

    @Test fun `an address is good until its time is over`() {
        assertFalse(Files.over("https://a.b/c")); assertFalse(Files.over("https://a.b/c?exp=2000", now = 1_000)); assertTrue(Files.over("https://a.b/c?exp=1200", now = 1_000))
    }
}
