import type { IConfig } from '@perfpatch/core/config.js';
import * as DeclaredPlans from '@perfpatch/core/declared_plans.js';
import { isFailure } from '@perfpatch/core/failure.js';
import { Perfpatch } from '@perfpatch/core/perfpatch.js';
import * as Report from '@perfpatch/core/report.js';
import * as ResponseChecks from '@perfpatch/core/response_checks.js';
import { ResponseRewriter } from '@perfpatch/core/response_rewriter.js';

export type { PlanInput } from '@perfpatch/core/compiler.js';
export type { IConditionsConfig } from '@perfpatch/core/conditions.js';
export type { IConfig, ICopiesConfig } from '@perfpatch/core/config.js';
export type { IRequest } from '@perfpatch/core/incoming_request.js';
export type { ITargetConfig, RequestPredicate } from '@perfpatch/core/target.js';

export interface IRespondOptions
{
	// The route pattern of the framework, for the `route` conditions of the targets.
	route?: string;
}

// The function that makes the response for the request, such as the next() of Astro's onRequest,
// or () => response for a response that the caller already has.
export type Next = () => Response | Promise<Response>;

export type FetchHandler = (request: Request, ...rest: unknown[]) => Response | Promise<Response>;


export class Fetch
{
	private readonly perfpatch: Perfpatch;


	public constructor(config: IConfig)
	{
		this.perfpatch = new Perfpatch(config);
	}


	public async respond(request: Request, next: Next, options: IRespondOptions = {}): Promise<Response>
	{
		const copy = this.tryServeCopy(request);

		if (copy !== null)
			return copy;

		return this.rewrite(request, await next(), options);
	}


	public wrapFetch(handler: FetchHandler): FetchHandler
	{
		return async (request: Request, ...rest: unknown[]): Promise<Response> => this.respond(request, () => handler(request, ...rest));
	}


	///////////////////////////////////////////////////////////////////////////////////
	// The steps of respond().
	///////////////////////////////////////////////////////////////////////////////////

	private tryServeCopy(request: Request): Response | null
	{
		if (request.method.toUpperCase() !== 'GET')
			return null;

		try
		{
			const copy_response = this.perfpatch.serveCopy(request.url);

			if (copy_response === null)
				return null;

			return new Response(copy_response.body, { status: copy_response.status, headers: copy_response.headers });
		}
		catch
		{
			return null;
		}
	}


	private async rewrite(request: Request, response: Response, options: IRespondOptions): Promise<Response>
	{
		try
		{
			return await this.rewriteResponse(request, response, options);
		}
		catch
		{
			return response;
		}
	}


	private async rewriteResponse(request: Request, response: Response, options: IRespondOptions): Promise<Response>
	{
		if (request.method.toUpperCase() !== 'GET')
			return response;

		// Only a page gets rewritten.
		const content_type = response.headers.get('content-type');

		if (content_type === null || !ResponseChecks.isHtml(content_type))
			return response;

		// @content-encoding
		const response_rewriter = this.perfpatch.createRewriter({
			method: request.method,
			url: request.url,
			headers: request.headers,
			route: options.route ?? null,
			status: response.status,
			content_type,
			declared_header: response.headers.get(DeclaredPlans.HEADER_NAME),
		});

		if (isFailure(response_rewriter))
			return Fetch.createUnreadResponse(response, Report.getUnchanged(response_rewriter.error));

		if (Number(response.headers.get('content-length')) > ResponseRewriter.MAX_HTML_BYTES)
			return Fetch.createUnreadResponse(response, Report.getUnchanged('too large'));

		const bytes = new Uint8Array(await response.arrayBuffer());
		const result = response_rewriter.rewrite(bytes);

		return Fetch.createRewrittenResponse(response, result.body, result.report);
	}


	private static createUnreadResponse(response: Response, report: string): Response
	{
		// @worker-encoding
		const out = new Response(response.body, response);

		out.headers.set(Report.HEADER_NAME, report);
		out.headers.delete(DeclaredPlans.HEADER_NAME);

		return out;
	}


	private static createRewrittenResponse(response: Response, body: Uint8Array, report: string): Response
	{
		// @worker-encoding
		const out = new Response(body, response);

		out.headers.delete(DeclaredPlans.HEADER_NAME);
		out.headers.set('content-length', String(body.byteLength));
		out.headers.set(Report.HEADER_NAME, report);

		return out;
	}
}
