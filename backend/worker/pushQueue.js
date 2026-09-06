/**
 * Announcement broadcast fan-out, as a queue producer and consumer.
 *
 * Phase 9. This is the only job in the migration that genuinely needs a queue
 * rather than a cron trigger, and it is worth being precise about why.
 *
 * ## The bug being fixed
 *
 * `services/pushService.js:206-217` fires an un-awaited async IIFE after the
 * response has already been sent, looping chunks of 50 recipients. At 10,000
 * students that is up to 10,000 outbound HTTPS calls continuing after the request
 * completed, with:
 *
 *   - no retry. A push service returning 503 loses that student's notification.
 *   - no visibility. Failures land in a `.catch()` that logs and moves on.
 *   - no back-pressure. The loop runs as fast as the event loop allows.
 *   - no completion signal. Nothing knows whether it finished.
 *
 * `USAGE_AUDIT.md:1457` records this as the #1 critical bottleneck, failing
 * between 1,000 and 2,000 students.
 *
 * ## Why a Worker cannot simply keep doing this
 *
 * A Worker has no "after the response" either. `ctx.waitUntil` extends the
 * invocation, but it is still bounded by the invocation's limits and gives no
 * retry — so porting the current shape would produce the same silent failure with
 * a different failure boundary. The work has to be handed to something durable.
 *
 * ## Why a queue rather than a cron trigger
 *
 * A cron trigger cannot react to a publish. The requirement is "when this happens,
 * do a lot of independent work reliably", which is precisely a queue's shape:
 * durable hand-off, per-message retry with backoff, and a dead-letter queue for
 * what never succeeds.
 *
 * ## Cost
 *
 * 10,000 recipients / 50 per message = 200 messages per broadcast. Three billed
 * operations per message (write, read, delete) x 4 broadcasts a month = **2,400
 * operations against 1,000,000 included.** Free, by three orders of magnitude.
 *
 * ## What stays synchronous
 *
 * Writing the `notifications` rows. They are the source of truth — the bell reads
 * them, and a push is only a hint that the bell changed. Deferring the rows would
 * mean a student opening the app before the queue drained would see nothing, which
 * is a worse failure than a late push. So the handler writes rows and returns; only
 * the outbound pushes are queued.
 */

/** How many recipients one message covers. */
export const CHUNK_SIZE = 50;

/**
 * Splits recipients into queue messages.
 *
 * 50 per message is a balance between two failure modes rather than a round number.
 * Too large and one poisoned subscription retries 500 others with it; too small and
 * a 10,000-student broadcast becomes 10,000 messages, each with its own billed
 * operations and its own invocation overhead. 50 keeps a retry cheap and the message
 * count in the low hundreds.
 *
 * Pure, and exported for testing.
 */
export const buildBatches = (recipients, { announcementId, chunkSize = CHUNK_SIZE } = {}) => {
  const batches = [];

  for (let i = 0; i < recipients.length; i += chunkSize) {
    batches.push({
      announcementId,
      /*
       * Subscription endpoints, not user ids.
       *
       * Resolving users to subscriptions at produce time rather than in the consumer
       * means the consumer needs no database access at all — it is a pure fan-out of
       * HTTPS calls. It also freezes the recipient set at publish time, so a student
       * who unsubscribes mid-broadcast is not re-added by a later retry.
       */
      subscriptions: recipients.slice(i, i + chunkSize),
      batch: batches.length,
      totalBatches: Math.ceil(recipients.length / chunkSize),
    });
  }

  return batches;
};

/**
 * Classifies a push delivery result.
 *
 * The three outcomes need different handling and conflating them is how a queue
 * either loses notifications or retries forever:
 *
 *   delivered  done.
 *   gone       404 or 410 — the subscription is dead. The endpoint should be
 *              deleted and the message must NOT be retried; retrying a 410 is an
 *              infinite loop with a guaranteed outcome.
 *   retry      anything else. A 503 from a push service is transient and the whole
 *              reason for using a queue.
 *
 * Pure, and exported for testing.
 */
export const classifyDelivery = (status) => {
  if (status >= 200 && status < 300) return 'delivered';
  if (status === 404 || status === 410) return 'gone';
  return 'retry';
};

/**
 * Processes one message.
 *
 * @param message   `{ subscriptions, announcementId, batch }`
 * @param send      `(subscription) => Promise<{ status }>`
 * @param log
 * @returns `{ delivered, gone, retry, goneEndpoints }`
 *
 * ## Why it does not throw on partial failure
 *
 * Throwing would retry the whole batch, re-sending to the students who already
 * received it — duplicate notifications for a partial failure. Instead the batch is
 * reported and only genuinely retryable failures are re-queued as a smaller
 * message, so a retry re-sends to nobody who succeeded.
 *
 * This is the property the current implementation lacks entirely: it has no concept
 * of a partial failure, so a batch either appeared to work or vanished.
 */
export const processBatch = async (message, send, log = console) => {
  const outcome = { delivered: 0, gone: 0, retry: 0, goneEndpoints: [], retrySubscriptions: [] };

  for (const subscription of message.subscriptions ?? []) {
    let status;
    try {
      // eslint-disable-next-line no-await-in-loop
      const response = await send(subscription);
      status = response?.status ?? 0;
    } catch {
      // A network failure is retryable, not fatal.
      status = 0;
    }

    const verdict = classifyDelivery(status);

    if (verdict === 'delivered') {
      outcome.delivered += 1;
    } else if (verdict === 'gone') {
      outcome.gone += 1;
      /*
       * The endpoint, not the student. A push endpoint is a capability URL — anyone
       * holding it can send that device a notification — so it is collected for
       * deletion and deliberately never logged. pushService.js:122-124 makes the
       * same distinction, logging subscription row ids rather than endpoints.
       */
      outcome.goneEndpoints.push(subscription.endpoint);
    } else {
      outcome.retry += 1;
      outcome.retrySubscriptions.push(subscription);
    }
  }

  log.info?.('push.batch_processed', {
    announcementId: message.announcementId,
    batch: message.batch,
    delivered: outcome.delivered,
    gone: outcome.gone,
    retry: outcome.retry,
  });

  return outcome;
};

/**
 * The Queue consumer entry point.
 *
 * Each message is acked or retried individually rather than the batch as a whole.
 * Cloudflare supports both, and per-message is the right choice here: one poisoned
 * subscription in a batch of 50 must not force 49 duplicate deliveries on retry.
 */
export const createQueueHandler = ({ send, deleteSubscriptions, log = console }) =>
  async function queue(batch, env, ctx) {
    for (const message of batch.messages) {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await processBatch(message.body, send, log);

      /*
       * Dead subscriptions are removed outside the retry path, and failure to remove
       * them is not allowed to fail the message. The push itself succeeded or
       * definitively did not; a database hiccup while tidying up should not cause a
       * re-send.
       */
      if (outcome.goneEndpoints.length > 0) {
        ctx?.waitUntil?.(
          deleteSubscriptions(outcome.goneEndpoints).catch((err) =>
            log.warn?.('push.prune_failed', { message: err.message })
          )
        );
      }

      if (outcome.retrySubscriptions.length > 0) {
        /*
         * Retried with ONLY the failures.
         *
         * `message.retry()` would re-deliver the original body, re-sending to every
         * student who already received it. Acking and re-queueing the remainder is
         * what makes a retry idempotent from the student's point of view.
         */
        message.ack();
        await env.PUSH_QUEUE.send({
          ...message.body,
          subscriptions: outcome.retrySubscriptions,
          retryOf: message.body.batch,
        });
      } else {
        message.ack();
      }
    }
  };
