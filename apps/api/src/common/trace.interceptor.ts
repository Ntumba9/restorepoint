import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import {
  childTrace,
  formatTraceparent,
  parseTraceparent,
  runWithTrace,
  startTrace,
} from '@restorepoint/observability';

/**
 * Gives every request a trace, and keeps the caller's when it sent one.
 *
 * A load balancer or a caller that already traces sends `traceparent`; that
 * value is honoured rather than replaced, so the request stays one trace across
 * whatever came before this API. When it is absent, or malformed, a new trace
 * starts here. The response carries the trace back, which is what lets someone
 * paste one id into a log search and find the whole request.
 *
 * The context is entered before the handler runs, so the outbox row written
 * inside the transaction further down records it without every layer in between
 * passing it along.
 */
@Injectable()
export class TraceInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<{ headers?: Record<string, string | string[] | undefined> }>();
    const response = http.getResponse<{ setHeader?: (name: string, value: string) => void }>();

    const incoming = request.headers?.traceparent;
    const parent =
      parseTraceparent(Array.isArray(incoming) ? incoming[0] : incoming) ?? startTrace();
    const trace = childTrace(parent);
    const traceparent = formatTraceparent(trace);
    response.setHeader?.('traceparent', traceparent);

    return runWithTrace(trace, () => next.handle());
  }
}
