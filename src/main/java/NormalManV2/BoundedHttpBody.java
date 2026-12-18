package NormalManV2;

import java.io.IOException;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;

final class BoundedHttpBody implements HttpResponse.BodySubscriber<byte[]> {
    private final CompletableFuture<byte[]> body = new CompletableFuture<>();
    private final HttpResponse.BodySubscriber<byte[]> buffer = HttpResponse.BodySubscribers.ofByteArray();
    private final long limit;
    private final boolean rejectedLength;
    private Flow.Subscription subscription;
    private long bytes;

    static HttpResponse.BodyHandler<byte[]> handler(int limit, long seconds) {
        return info -> new BoundedHttpBody(limit, seconds, info.headers().allValues("Content-Length"));
    }

    private BoundedHttpBody(int limit, long seconds, List<String> lengths) {
        this.limit = limit;
        rejectedLength = lengths.size() > 1 || (!lengths.isEmpty() && invalidLength(lengths.getFirst(), limit));
        body.orTimeout(seconds, TimeUnit.SECONDS);
        buffer.getBody().whenComplete((value, error) -> {
            if (error == null) body.complete(value);
            else body.completeExceptionally(error);
        });
    }

    private static boolean invalidLength(String value, long limit) {
        try {
            long length = Long.parseLong(value);
            return length < 0 || length > limit;
        } catch (NumberFormatException invalid) {
            return true;
        }
    }

    @Override public CompletionStage<byte[]> getBody() { return body; }

    @Override public void onSubscribe(Flow.Subscription subscription) {
        this.subscription = subscription;
        body.whenComplete((value, error) -> { if (error != null) subscription.cancel(); });
        if (rejectedLength) body.completeExceptionally(new IOException("The server response exceeds the supported size or has an invalid length."));
        if (!body.isDone()) buffer.onSubscribe(subscription);
    }

    @Override public void onNext(List<ByteBuffer> chunks) {
        if (body.isDone()) return;
        for (ByteBuffer chunk : chunks) bytes += chunk.remaining();
        if (bytes > limit) {
            subscription.cancel();
            body.completeExceptionally(new IOException("The server response exceeds the supported size."));
            return;
        }
        buffer.onNext(chunks);
    }

    @Override public void onError(Throwable error) { body.completeExceptionally(error); }
    @Override public void onComplete() { if (!body.isDone()) buffer.onComplete(); }
}
