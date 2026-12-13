package console.validator

import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException

/** How many times a run writes its outcome before giving up (the Lambda then fails and S3 retries it). */
internal const val RECORD_ATTEMPTS = 4

/**
 * Writes a submission's outcome once. A cancelled write means either another run recorded it (the
 * submission has moved on: nothing to do) or two runs wrote at once and DynamoDB cancelled both
 * (still `uploading`): then it waits a little, longer each time and at random, and writes again, so the
 * submission doesn't stay `uploading` with no one to move it. [write] builds its items afresh each time.
 */
internal fun recordOnce(
    submissionId: String,
    stillUploading: () -> Boolean,
    attempts: Int = RECORD_ATTEMPTS,
    pause: (attempt: Int) -> Unit = { Thread.sleep((200L shl it) + (0L..200L).random()) },
    write: () -> String,
): String {
    for (attempt in 0 until attempts) {
        try {
            return write()
        } catch (e: TransactionCanceledException) {
            if (!stillUploading()) return "someone else recorded $submissionId"
            if (attempt == attempts - 1) throw e
            pause(attempt)
        }
    }
    error("unreachable")
}
