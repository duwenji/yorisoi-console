package console.validator

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException

class RecordTest {
    private fun cancelled() = TransactionCanceledException.builder().message("Transaction cancelled [TransactionConflict]").build()

    @Test
    fun `writes once when nothing is in the way`() {
        var writes = 0
        assertEquals("passed s1", recordOnce("s1", stillUploading = { error("not read") }, pause = {}) { writes++; "passed s1" })
        assertEquals(1, writes)
    }

    @Test
    fun `stops when another run recorded the outcome`() {
        var writes = 0
        val result = recordOnce("s1", stillUploading = { false }, pause = {}) { writes++; throw cancelled() }
        assertEquals("someone else recorded s1", result)
        assertEquals(1, writes)
    }

    @Test
    fun `writes again when both runs were cancelled and it is still uploading`() {
        var writes = 0
        val pauses = mutableListOf<Int>()
        val result = recordOnce("s1", stillUploading = { true }, pause = { pauses += it }) {
            writes++
            if (writes < 3) throw cancelled()
            "passed s1"
        }
        assertEquals("passed s1", result)
        assertEquals(3, writes)
        assertEquals(listOf(0, 1), pauses)
    }

    @Test
    fun `gives up after the last attempt so the Lambda fails and S3 retries`() {
        var writes = 0
        assertThrows(TransactionCanceledException::class.java) {
            recordOnce("s1", stillUploading = { true }, attempts = 3, pause = {}) { writes++; throw cancelled() }
        }
        assertEquals(3, writes)
    }
}
