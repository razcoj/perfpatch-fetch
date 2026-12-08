import assert from 'node:assert/strict';
import {
	existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import * as Compiler from '@perfpatch/core/compiler.js';
import * as CopyRules from '@perfpatch/core/copy_rules.js';
import { isFailure } from '@perfpatch/core/failure.js';
import { ResponseRewriter } from '@perfpatch/core/response_rewriter.js';
import { Fetch, type FetchHandler, type IConfig, type ICopiesConfig } from '../src/fetch.js';


const logged: string[] = [];

const perfpatch = new Fetch({
	hosts: ['example.com'],
	declared: true,
	log: (line) => { logged.push(line); },
	plans: {
		hero: 'code "x()"\nbody_b "<i id=\\"bb\\"></i>"\n\n[/a.js]\nexecution defer\nreplace "a" "b"',
		ab: 'code "ab()"',
		bad: 'nonsense',
		shop: 'code "shop()"',
		item: 'code "item()"',
	},
	targets: [
		{ path: ['/', '/products/*'], plans: ['hero'] },
		{ cookie: { ab: 'b' }, plans: ['ab'] },
		{ path: '/bad', plans: ['bad'] },
		{ html: 'body.shop', plans: ['shop'] },
		{ route: '/items/[id]', plans: ['item'] },
	],
});

// A config whose plans do not depend on the page, without an html target and with `declared` false.
const quick = new Fetch({
	plans: { hero: 'code "x()"' },
	targets: [{ path: '/', plans: ['hero'] }],
	declared: false,
	log: (line) => { logged.push(line); },
});

// A config with an html target, whose path condition decides before the page is read.
const html_target = new Fetch({
	plans: { shop: 'code "shop()"' },
	targets: [{ path: '/products/*', html: 'body.shop', plans: ['shop'] }],
	declared: false,
	log: (line) => { logged.push(line); },
});

const page = '<!DOCTYPE html><html><head><title>t</title></head><body><script src="/a.js" async></script><p>caf\u00E9</p></body></html>';

const rewritten = '<!DOCTYPE html><html><head><script>x()</script><title>t</title></head>'
	+ '<body><script defer src="/a.js"></script><p>caf\u00E9</p><i id="bb"></i></body></html>';

const shop_page = page.replace('<body>', '<body class="shop">');
const declaring_page = page.replace('<title>t</title>', '<title>t</title><meta name="perfpatch-plans" content="item nope">');

describe('the config', () =>
{
	it('a document that does not compile is logged at start', () =>
	{
		assert.deepEqual(logged, ['perfpatch: the plan bad, line 1, column 1: nonsense is not a setting.']);
	});

	it('without process.getBuiltinModule(), a folder under plans throws an Error', () =>
	{
		// An edge runtime without process.getBuiltinModule() cannot read a folder.
		const get_builtin_module = process.getBuiltinModule;

		process.getBuiltinModule = undefined as unknown as typeof process.getBuiltinModule;

		assert.throws(
			() => new Fetch({ plans: 'plans', targets: [] }),
			{ name: 'Error', message: 'The plans folder "plans" cannot be read, because this runtime does not have node:fs.' }
		);

		process.getBuiltinModule = get_builtin_module;
	});

	it('a plan a target names without a document is reported as missing', async () =>
	{
		const without_document = new Fetch({ plans: { a: 'code "1"' }, targets: [{ plans: ['b'] }], log: () => {} });

		assert.equal(getReport(await without_document.respond(getRequest('/'), () => getHtmlResponse())), 'unchanged, failed b missing');
	});

	it('a key that is not a key of the config throws', () =>
	{
		assert.throws(
			() => new Fetch({ plans: {}, targets: [], directory: 'x' } as unknown as IConfig),
			{
				name: 'TypeError',
				message: 'The config has a key "directory" that is not one of plans, targets, hosts, declared, log, copies and dev.',
			}
		);
	});
});


describe('a page in scope', () =>
{
	it('the plans of the targets that match are applied, with the report and the length, the status and the type kept', async () =>
	{
		const applied = await perfpatch.respond(getRequest('/'), () => getHtmlResponse());

		assert.equal(await applied.text(), rewritten, 'the plans of the targets that match are applied');
		assert.equal(getReport(applied), 'applied hero', 'the report is in the header');

		assert.equal(
			applied.headers.get('content-length'),
			String(new TextEncoder().encode(rewritten).byteLength),
			'content-length is the byte length of the new body'
		);

		assert.deepEqual(
			[applied.status, applied.headers.get('content-type')],
			[200, 'text/html; charset=utf-8'],
			'the status and the content type are not changed'
		);
	});

	it('a response from fetch() keeps its headers, and its body is rewritten, because fetch() decompressed it', async () =>
	{
		// An origin that sends the page compressed.
		const origin = createServer((_req, res) =>
		{
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'x-keep': '1' });
			res.end(gzipSync(page));
		});

		await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()));

		const origin_url = 'http://127.0.0.1:' + (origin.address() as AddressInfo).port + '/';
		const fetched = await perfpatch.respond(getRequest('/'), () => fetch(origin_url));

		origin.close();

		assert.deepEqual(
			[fetched.headers.get('content-encoding'), fetched.headers.get('x-keep')],
			['gzip', '1'],
			'the content-encoding header and the other headers are not changed'
		);

		assert.equal(await fetched.text(), rewritten, 'the body is rewritten');
	});

	it('a compressed response created in code is reported as invalid utf-8, its header and its bytes not changed', async () =>
	{
		const built = await perfpatch.respond(getRequest('/'), () => getHtmlResponse(200, { 'content-encoding': 'gzip' }, gzipSync(page)));

		assert.deepEqual(
			[getReport(built), built.headers.get('content-encoding'), [...new Uint8Array(await built.arrayBuffer()).slice(0, 2)]],
			['unchanged, invalid utf-8', 'gzip', [0x1F, 0x8B]]
		);
	});

	it('a 404 is changed', async () =>
	{
		assert.equal(getReport(await perfpatch.respond(getRequest('/products/x'), () => getHtmlResponse(404))), 'applied hero');
	});

	it('a cookie condition adds its plan after the path target', async () =>
	{
		const with_cookie = await perfpatch.respond(getRequest('/products/x', { cookie: 'ab=b' }), () => getHtmlResponse());

		assert.equal(getReport(with_cookie), 'applied hero ab');
	});

	it('a plan whose document did not compile is reported as failed', async () =>
	{
		assert.equal(getReport(await perfpatch.respond(getRequest('/bad'), () => getHtmlResponse())), 'unchanged, failed bad invalid');
	});
});


describe('plans from the page and the route', () =>
{
	it('an html target matches the class of the body', async () =>
	{
		const shop = await perfpatch.respond(getRequest('/other'), () => getHtmlResponse(200, {}, shop_page));

		assert.deepEqual(
			[getReport(shop), (await shop.text()).includes('<script>shop()</script>')],
			['applied shop', true]
		);
	});

	it('the meta tag of the page declares a plan, and a declared name the config does not have is logged once', async () =>
	{
		const declaring = await perfpatch.respond(getRequest('/other'), () => getHtmlResponse(200, {}, declaring_page));

		assert.deepEqual(
			[getReport(declaring), (await declaring.text()).includes('<script>item()</script>')],
			['applied item', true],
			'the declared plan applies'
		);

		await perfpatch.respond(getRequest('/other'), () => getHtmlResponse(200, {}, declaring_page));

		assert.deepEqual(
			logged.filter((line) => line.includes('nope')),
			['perfpatch: a page declares the plan nope, which the config does not have, so it is dropped.'],
			'the name is logged once'
		);
	});

	it('a second adapter in the process logs the same declared name', async () =>
	{
		const second_logged: string[] = [];

		const second = new Fetch({
			plans: { item: 'code "item()"' },
			targets: [{ path: '/', plans: ['item'] }],
			declared: true,
			log: (line) => { second_logged.push(line); },
		});

		await second.respond(getRequest('/other'), () => getHtmlResponse(200, {}, declaring_page));

		assert.deepEqual(
			second_logged.filter((line) => line.includes('nope')),
			['perfpatch: a page declares the plan nope, which the config does not have, so it is dropped.']
		);
	});

	it('the Perfpatch-Plans header declares a plan, and is removed', async () =>
	{
		const by_header = await perfpatch.respond(getRequest('/other'), () => getHtmlResponse(200, { 'perfpatch-plans': 'item' }));

		assert.deepEqual(
			[getReport(by_header), by_header.headers.get('perfpatch-plans')],
			['applied item', null]
		);
	});

	it('the header is removed from a response that passes through too', async () =>
	{
		const redirect = await perfpatch.respond(
			getRequest('/'),
			() => getHtmlResponse(301, { location: '/x', 'perfpatch-plans': 'item' })
		);

		assert.deepEqual(
			[getReport(redirect), redirect.headers.get('perfpatch-plans')],
			['unchanged, status 301', null]
		);
	});

	it('a route passed by the application', async () =>
	{
		const by_route = await perfpatch.respond(getRequest('/items/5'), () => getHtmlResponse(), { route: '/items/[id]' });

		assert.equal(getReport(by_route), 'applied item');
	});

	it('without the route, the target does not match', async () =>
	{
		assert.equal(getReport(await perfpatch.respond(getRequest('/items/5'), () => getHtmlResponse())), 'unchanged, no plan in scope');
	});

	it('with no target that needs the page, a page outside every target streams through unread', async () =>
	{
		const unread = getHtmlResponse();
		const outside = await quick.respond(getRequest('/other'), () => unread);

		assert.deepEqual(
			[getReport(outside), unread.bodyUsed],
			['unchanged, no plan in scope', false]
		);
	});

	it('a page in scope is read', async () =>
	{
		const read = getHtmlResponse();

		await quick.respond(getRequest('/'), () => read);
		assert.equal(read.bodyUsed, true);
	});

	it('with an html target whose path the request fails, the page streams through unread', async () =>
	{
		const unread = getHtmlResponse();
		const outside = await html_target.respond(getRequest('/about'), () => unread);

		assert.deepEqual(
			[getReport(outside), unread.bodyUsed],
			['unchanged, no plan in scope', false]
		);
	});

	it('with declared true, every page is read', async () =>
	{
		const other_page = getHtmlResponse();

		await perfpatch.respond(getRequest('/other'), () => other_page);
		assert.equal(other_page.bodyUsed, true);
	});
});


describe('what passes through', () =>
{
	it('a response that is not HTML is the same object', async () =>
	{
		const json = new Response('{"a":1}', { headers: { 'content-type': 'application/json' } });

		assert.equal(await perfpatch.respond(getRequest('/'), () => json), json);
	});

	it('the response to a POST is the same object', async () =>
	{
		const response = getHtmlResponse();

		assert.equal(await perfpatch.respond(new Request('https://example.com/', { method: 'POST' }), () => response), response);
	});

	it('a redirect is not changed', async () =>
	{
		const redirect = await perfpatch.respond(getRequest('/'), () => getHtmlResponse(301, { location: '/x' }));

		assert.deepEqual(
			[getReport(redirect), redirect.status, await redirect.text()],
			['unchanged, status 301', 301, page]
		);
	});

	it('a page that is not UTF-8 is not changed', async () =>
	{
		const not_utf_8 = await perfpatch.respond(
			getRequest('/'),
			() => getHtmlResponse(200, { 'content-type': 'text/html; charset=iso-8859-1' })
		);

		assert.equal(getReport(not_utf_8), 'unchanged, not utf-8');
	});

	it('a page over MAX_HTML_BYTES is not changed', async () =>
	{
		const big_body = 'a'.repeat(ResponseRewriter.MAX_HTML_BYTES + 1);
		const big = await perfpatch.respond(getRequest('/'), () => getHtmlResponse(200, {}, big_body));

		assert.deepEqual(
			[getReport(big), (await big.text()).length],
			['unchanged, too large', big_body.length]
		);
	});

	it('a Content-Length over MAX_HTML_BYTES passes the response through unread', async () =>
	{
		const big_body = 'a'.repeat(ResponseRewriter.MAX_HTML_BYTES + 1);
		const with_length = getHtmlResponse(200, { 'content-length': String(big_body.length) }, big_body);
		const big = await perfpatch.respond(getRequest('/'), () => with_length);

		assert.deepEqual(
			[getReport(big), with_length.bodyUsed, (await big.text()).length],
			['unchanged, too large', false, big_body.length]
		);
	});

	it('a page that is not valid UTF-8 is not changed, and keeps its bytes', async () =>
	{
		const invalid_bytes = new Uint8Array([0x3C, 0x68, 0x65, 0x61, 0x64, 0x3E, 0xFF]);
		const invalid = await perfpatch.respond(getRequest('/'), () => getHtmlResponse(200, {}, invalid_bytes));

		assert.deepEqual(
			[getReport(invalid), [...new Uint8Array(await invalid.arrayBuffer())]],
			['unchanged, invalid utf-8', [...invalid_bytes]]
		);
	});

	it('a response whose body was read is returned as it is', async () =>
	{
		const read = getHtmlResponse();

		await read.text();

		const response = await perfpatch.respond(getRequest('/'), () => read);

		assert.equal(response, read, 'the same object');
		assert.equal(getReport(response), null, 'without the header');
	});

	it('a next() that throws rejects respond()', async () =>
	{
		await assert.rejects(perfpatch.respond(getRequest('/'), () => { throw new Error('boom'); }), { message: 'boom' });
	});
});


describe('wrapFetch()', () =>
{
	it('a wrapped handler has its response rewritten', async () =>
	{
		const handler = perfpatch.wrapFetch(async (request: Request) => getHtmlResponse(200, { 'x-url': request.url }));
		const wrapped = await handler(getRequest('/'));

		assert.deepEqual(
			[getReport(wrapped), wrapped.headers.get('x-url'), await wrapped.text()],
			['applied hero', 'https://example.com/', rewritten]
		);
	});

	it('wrapFetch() passes the other arguments of the platform to the handler', async () =>
	{
		let received: unknown[] = [];

		const handler = perfpatch.wrapFetch(async (_request: Request, ...rest: unknown[]) =>
		{
			received = rest;

			return getHtmlResponse();
		});

		const env = { KV: 'a binding' };
		const context = { waitUntil: () => {} };

		await handler(getRequest('/'), env, context);
		assert.deepEqual(received, [env, context]);
	});
});


const directory = mkdtempSync(join(tmpdir(), 'perfpatch-fetch-'));
const hero_path = join(directory, 'hero.pxdl');
const folder_logged: string[] = [];

writeFileSync(hero_path, 'code "x()"');

const from_folder = new Fetch({
	plans: directory,
	targets: [{ path: '/', plans: ['hero'] }, { path: '/gone', plans: ['gone'] }],
	dev: true,
	declared: true,
	log: (line) => { folder_logged.push(line); },
});

after(() => { rmSync(directory, { recursive: true, force: true }); });

describe('a folder of plans', () =>
{
	it('a plan of the folder applies', async () =>
	{
		const applied = await from_folder.respond(getRequest('/'), () => getHtmlResponse());

		assert.deepEqual(
			[getReport(applied), (await applied.text()).includes('<script>x()</script>')],
			['applied hero', true]
		);
	});

	it('a plan a target lists without a file is reported as missing, and one line is logged, once', async () =>
	{
		assert.equal(
			getReport(await from_folder.respond(getRequest('/gone'), () => getHtmlResponse())),
			'unchanged, failed gone missing',
			'the plan is reported as missing'
		);

		const missing_line = 'gone.pxdl is missing or cannot be read, so the plan gone is reported as failed.';

		assert.equal(folder_logged.filter((line) => line.endsWith(missing_line)).length, 1, 'one line is logged, once');
	});

	it('a page that declares a plan of the targets without a file reports it as missing', async () =>
	{
		const declaring_gone = page.replace('<title>t</title>', '<title>t</title><meta name="perfpatch-plans" content="gone">');
		const response = await from_folder.respond(getRequest('/other'), () => getHtmlResponse(200, {}, declaring_gone));

		assert.equal(getReport(response), 'unchanged, failed gone missing');
	});

	it('with dev: true, a changed document applies on the next request', async () =>
	{
		// PlanFolder compares the size and the mtime of a file to find a change. The new document
		// has the size of the old one, and two writes close together can share an mtime, so the
		// mtime is moved forward.
		writeFileSync(hero_path, 'code "y()"');

		utimesSync(
			hero_path,
			new Date(),
			new Date(Date.now() + 2000)
		);

		const changed = await from_folder.respond(getRequest('/'), () => getHtmlResponse());

		assert.equal((await changed.text()).includes('<script>y()</script>'), true);
	});

	it('dev has to be a boolean', () =>
	{
		assert.throws(
			() => new Fetch({ plans: directory, targets: [], dev: 'yes' } as unknown as IConfig),
			{ name: 'TypeError', message: 'The dev of the config is not a boolean.' }
		);
	});

	it('a folder that cannot be read throws an Error', () =>
	{
		const missing_folder = join(directory, 'none');

		assert.throws(
			() => new Fetch({ plans: missing_folder, targets: [] }),
			(thrown: unknown) => thrown instanceof Error && thrown.name === 'Error'
				&& thrown.message.startsWith('The plans folder ' + JSON.stringify(missing_folder) + ' cannot be read: ')
		);
	});

	it('with dev: true, a folder that cannot be read reports every plan as missing, and logs one line, until it is read again', async () =>
	{
		const away = directory + '-away';
		const unreadable_start = 'perfpatch: the plans folder ' + directory + ' cannot be read, so every plan is reported as missing: ';

		renameSync(directory, away);

		try
		{
			assert.equal(
				getReport(await from_folder.respond(getRequest('/'), () => getHtmlResponse())),
				'unchanged, failed hero missing',
				'every plan is reported as missing'
			);

			await from_folder.respond(getRequest('/'), () => getHtmlResponse());
			assert.equal(
				folder_logged.filter((line) => line.startsWith(unreadable_start)).length,
				1,
				'one line is logged for two requests'
			);
		}
		finally
		{
			renameSync(away, directory);
		}

		assert.equal(
			getReport(await from_folder.respond(getRequest('/'), () => getHtmlResponse())),
			'applied hero',
			'the plans apply again'
		);
	});

	it('with dev false, a changed document does not take effect', async () =>
	{
		const read_once = new Fetch({ plans: directory, targets: [{ path: '/', plans: ['hero'] }], log: () => {} });
		const before_change = await (await read_once.respond(getRequest('/'), () => getHtmlResponse())).text();

		writeFileSync(hero_path, 'code "w()"');

		utimesSync(
			hero_path,
			new Date(),
			new Date(Date.now() + 8000)
		);

		const after_change = await (await read_once.respond(getRequest('/'), () => getHtmlResponse())).text();

		assert.equal(after_change, before_change, 'the page is the one from before the change');
		assert.equal(after_change.includes('<script>w()</script>'), false, 'the new document is not applied');
	});

	it('a file that is not .pxdl and a folder named like one are not plans', async () =>
	{
		writeFileSync(join(directory, 'notes.txt'), 'code "notes()"');
		mkdirSync(join(directory, 'sub.pxdl'));

		const sub_logged: string[] = [];
		const with_sub = new Fetch({
			plans: directory,
			targets: [{ path: '/', plans: ['sub'] }],
			log: (line) => { sub_logged.push(line); },
		});

		assert.equal(
			getReport(await with_sub.respond(getRequest('/'), () => getHtmlResponse())),
			'unchanged, failed sub missing',
			'the folder sub.pxdl is not the plan sub'
		);

		assert.equal(sub_logged.some((line) => line.includes('notes')), false, 'notes.txt is not a plan');
	});
});


const source = mkdtempSync(join(tmpdir(), 'perfpatch-fetch-copies-'));
const copies_logged: string[] = [];

mkdirSync(join(source, 'js'));
writeFileSync(join(source, 'js', 'app.js'), 'const debug = true;\n');
writeFileSync(join(source, 'js', 'same.js'), 'const a = 1;\n');
writeFileSync(join(source, 'js', 'big.js'), 'a'.repeat(100));

const copies_plan = [
	'[/js/app.js]', 'replace "debug = true" "debug = false"', '',
	'[/js/same.js]', 'replace "debug" "x"', '',
	'[/js/big.js]', 'replace "a" "b"',
].join('\n');

const copy_page = '<html><head></head><body><script src="/js/app.js"></script><script src="/js/same.js"></script>'
	+ '<script src="/js/big.js"></script></body></html>';

const with_copies = new Fetch({
	hosts: ['example.com'],
	plans: { app: copies_plan },
	targets: [{ path: '/', plans: ['app'] }],
	copies: { source, max_bytes: 64 },
	log: (line) => { copies_logged.push(line); },
});

const copies_handler = with_copies.wrapFetch(async (request: Request) =>
{
	if (new URL(request.url).pathname === '/')
		return getHtmlResponse(200, {}, copy_page);

	return new Response('not found', { status: 404 });
});

// copies.output is a folder that does not exist yet. The copy of /js/app.js is written at the path
// of its URL, so that a web server that serves the folder serves it.
const output = join(source, 'out', 'copies');

const output_config = {
	hosts: ['example.com'],
	plans: { app: copies_plan },
	targets: [{ path: '/', plans: ['app'] }],
	copies: { source, output, max_bytes: 64 },
};

// A folder outside the source and the output of the copies, for the tests on links.
const outside = mkdtempSync(join(tmpdir(), 'perfpatch-fetch-outside-'));

after(() =>
{
	rmSync(source, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

describe('the copies of resources', () =>
{
	// The page with the copy, and the URL path of the copy of /js/app.js in it.
	let copies_page = '';
	let copy_url_path = '';

	before(async () =>
	{
		copies_page = await (await copies_handler(getRequest('/'))).text();
		copy_url_path = /\/js\/app\.perfpatch-[0-9a-f]{16}\.js/.exec(copies_page)?.[0] ?? '';
	});

	it('with wrapFetch(), a tag gets the URL of the copy, beside its original', () =>
	{
		assert.equal(copy_url_path !== '' && copies_page.includes('<script src="' + copy_url_path + '">'), true);
	});

	it('a GET of the copy returns the file after the replaces, with its type and cache-control for a year, immutable', async () =>
	{
		const copy = await copies_handler(getRequest(copy_url_path));

		assert.deepEqual(
			[copy.status, await copy.text()],
			[200, 'const debug = false;\n'],
			'the file after the replaces'
		);

		assert.deepEqual(
			[copy.headers.get('content-type'), copy.headers.get('cache-control')],
			['text/javascript; charset=utf-8', 'public, max-age=31536000, immutable'],
			'the type and the cache-control'
		);
	});

	it('the tag of a file that its replaces do not change points at the file, and one line is logged, once', () =>
	{
		assert.equal(copies_page.includes('<script src="/js/same.js">'), true, 'the tag points at the file');

		assert.equal(
			copies_logged.filter((line) => line.endsWith('js/same.js, because its replaces do not change the file.')).length,
			1,
			'one line is logged, once'
		);
	});

	it('the URL of a file over max_bytes is not changed, and one line is logged, once', () =>
	{
		assert.equal(copies_page.includes('<script src="/js/big.js">'), true, 'the tag points at the file');
		assert.equal(
			copies_logged.filter((line) => line.endsWith('big.js is larger than 64 bytes.')).length,
			1,
			'one line is logged, once'
		);
	});

	it('a copy that no rule has is redirected to its original', async () =>
	{
		const stale = await copies_handler(getRequest('/js/app.perfpatch-0000000000000000.js'));

		assert.deepEqual(
			[stale.status, stale.headers.get('location')],
			[302, '/js/app.js']
		);
	});

	it('a copy path that starts with // gets no copy', async () =>
	{
		assert.equal((await copies_handler(getRequest('//x' + copy_url_path))).status, 404);
	});

	it('respond() serves a copy, without calling next()', async () =>
	{
		let next_ran = false;

		const responded_copy = await with_copies.respond(getRequest(copy_url_path), () =>
		{
			next_ran = true;

			return getHtmlResponse(200, {}, copy_page);
		});

		assert.deepEqual(
			[responded_copy.status, await responded_copy.text(), next_ran],
			[200, 'const debug = false;\n', false]
		);
	});

	it('respond() rewrites a page with the copy URL', async () =>
	{
		const page_with_copy = await (await with_copies.respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page))).text();

		assert.equal(page_with_copy.includes('<script src="' + copy_url_path + '">'), true);
	});

	it('a copy of a file whose URL path has a percent-escape gets a percent-encoded URL, and is served at it', async () =>
	{
		writeFileSync(join(source, 'js', 'a b.js'), 'const debug = true;\n');

		const escaped_handler = new Fetch({
			hosts: ['example.com'],
			plans: { app: '[/js/a%20b.js]\nreplace "debug = true" "debug = false"' },
			targets: [{ path: '/', plans: ['app'] }],
			copies: { source },
		}).wrapFetch(async () => getHtmlResponse(200, {}, '<html><head></head><body><script src="/js/a%20b.js"></script></body></html>'));

		const escaped_page = await (await escaped_handler(getRequest('/'))).text();
		const escaped_copy_url_path = /\/js\/a%20b\.perfpatch-[0-9a-f]{16}\.js/.exec(escaped_page)?.[0] ?? '';

		assert.notEqual(escaped_copy_url_path, '', 'the page has the percent-encoded URL of the copy');
		const escaped_copy = await escaped_handler(getRequest(escaped_copy_url_path));

		assert.equal(await escaped_copy.text(), 'const debug = false;\n', 'the copy is served at it');
	});

	it('copies.output is made at start, the page points at the copy, and the folder contains it under its URL path', async () =>
	{
		const with_output = new Fetch(output_config);

		assert.equal(existsSync(output), true, 'copies.output is made at start');

		const output_page = await (await with_output.respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page))).text();

		assert.equal(output_page.includes('<script src="' + copy_url_path + '">'), true, 'the page points at the copy');

		const output_file = join(output, copy_url_path);

		const written = existsSync(output_file)
			? readFileSync(output_file, 'utf8')
			: null;

		assert.equal(written, 'const debug = false;\n', 'the folder contains the copy under its URL path');
	});

	it('after a restart, the copy is read back from copies.output', async () =>
	{
		await new Fetch(output_config).respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page));

		// The file is overwritten with a marker, so that a copy made again from the original would
		// differ from it.
		writeFileSync(join(output, copy_url_path), '// written before the restart\n');

		const restarted = await new Fetch(output_config).respond(
			getRequest(copy_url_path),
			() => { throw new Error('next() was called'); }
		);

		assert.equal(await restarted.text(), '// written before the restart\n');
	});

	it('a copy that cannot be written to copies.output leaves the tag as it is, and one line is logged, once', async () =>
	{
		// A file named js is written where the folder js/ of the copy has to go, so that the copy
		// cannot be written.
		const blocked = join(source, 'blocked');
		const blocked_logged: string[] = [];

		mkdirSync(blocked);
		writeFileSync(join(blocked, 'js'), '');

		const with_blocked = new Fetch({
			...output_config,
			copies: { source, output: blocked, max_bytes: 64 },
			log: (line) => { blocked_logged.push(line); },
		});

		await with_blocked.respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page));

		const blocked_page = await (await with_blocked.respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page))).text();

		assert.equal(blocked_page.includes('<script src="/js/app.js">'), true, 'the tag is left as it is');
		assert.equal(
			blocked_logged.filter((line) => line.includes('its copy cannot be written to ')).length,
			1,
			'one line is logged, once'
		);
	});

	it('a copy whose path in copies.output is a folder logs one line for two pages', async () =>
	{
		// A folder at the path of the copy of /js/app.js makes the rename of the temporary file
		// fail.
		const occupied = join(source, 'occupied');
		const occupied_logged: string[] = [];

		mkdirSync(join(occupied, copy_url_path), { recursive: true });

		const with_occupied = new Fetch({
			...output_config,
			copies: { source, output: occupied, max_bytes: 64 },
			log: (line) => { occupied_logged.push(line); },
		});

		await with_occupied.respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page));
		await with_occupied.respond(getRequest('/'), () => getHtmlResponse(200, {}, copy_page));

		assert.equal(occupied_logged.filter((line) => line.includes('its copy cannot be written to ')).length, 1);
	});

	it('an output that is not a folder path throws', () =>
	{
		assert.throws(
			() => new Fetch({ plans: {}, targets: [], copies: { source, output: '' } }),
			{ name: 'TypeError', message: 'The output of the copies of the config is not a folder path.' }
		);
	});

	it('the old key cache throws', () =>
	{
		assert.throws(
			() => new Fetch({ plans: {}, targets: [], copies: { source, cache: 'x' } as unknown as { source: string } }),
			{ name: 'TypeError', message: 'The copies of the config have a key "cache" that is not one of source, output and max_bytes.' }
		);
	});

	it('copies without a source throw', () =>
	{
		assert.throws(
			() => new Fetch({ plans: {}, targets: [], copies: {} as unknown as { source: string } }),
			{ name: 'TypeError', message: 'The source of the copies of the config is not a folder path.' }
		);
	});

	it('max_bytes has to be a positive whole number', () =>
	{
		for (const max_bytes of [0, 'big'])
		{
			assert.throws(
				() => new Fetch({ plans: {}, targets: [], copies: { source, max_bytes: max_bytes as number } }),
				{ name: 'TypeError', message: 'The max_bytes of the copies of the config is not a positive whole number.' }
			);
		}
	});

	it('a source that cannot be read throws', () =>
	{
		const missing_source = join(source, 'none');

		assert.throws(
			() => new Fetch({ plans: {}, targets: [], copies: { source: missing_source } }),
			(thrown: unknown) => thrown instanceof Error && thrown.name === 'Error'
				&& thrown.message.startsWith('The copies source ' + JSON.stringify(missing_source) + ' cannot be read: ')
		);
	});

	it('without process.getBuiltinModule(), copies throw', () =>
	{
		const get_builtin_module = process.getBuiltinModule;

		process.getBuiltinModule = undefined as unknown as typeof process.getBuiltinModule;

		assert.throws(
			() => new Fetch({ plans: {}, targets: [], copies: { source } }),
			{ name: 'Error', message: 'The copies of the config name a folder, which this runtime cannot read.' }
		);

		process.getBuiltinModule = get_builtin_module;
	});

	it('a copy name that repeats a hash is redirected to its original', async () =>
	{
		const app_hash = /perfpatch-([0-9a-f]{16})/.exec(copy_url_path)?.[1] ?? '';
		const repeated = await copies_handler(getRequest('/js/app.perfpatch-' + app_hash + '-' + app_hash + '.js'));

		assert.deepEqual(
			[repeated.status, repeated.headers.get('location')],
			[302, '/js/app.js']
		);
	});

	it('a file whose real path is outside copies.source is not copied, and a request for its copy is redirected', async () =>
	{
		writeFileSync(join(outside, 'secret.js'), 'const debug = true;\n');
		symlinkSync(join(outside, 'secret.js'), join(source, 'js', 'link.js'));

		const linked = await renderWithCopies('/js/link.js', '[/js/link.js]\nreplace "debug = true" "debug = false"', { source });

		assert.equal(linked.html.includes('<script src="/js/link.js">'), true, 'the tag keeps its URL');
		assert.equal(linked.logged.some((line) => line.endsWith(' is outside ' + source + '.')), true, 'the reason is logged');

		const copy = await linked.handler(getRequest('/js/link.perfpatch-0123456789abcdef.js'));

		assert.deepEqual(
			[copy.status, copy.headers.get('location')],
			[302, '/js/link.js'],
			'a request for its copy is redirected to the original'
		);
	});

	it('a link named .js to a file with another extension is refused', async () =>
	{
		writeFileSync(join(source, 'data.json'), '{"debug": true}\n');
		symlinkSync(join(source, 'data.json'), join(source, 'js', 'data.js'));

		const linked = await renderWithCopies('/js/data.js', '[/js/data.js]\nreplace "true" "false"', { source });

		assert.equal(linked.html.includes('<script src="/js/data.js">'), true, 'the tag keeps its URL');
		assert.equal(linked.logged.some((line) => line.endsWith('js/data.js is not a .css or .js file.')), true, 'the reason is logged');
	});

	it('a copy whose folder in copies.output is a link to a folder outside it is not written', async () =>
	{
		const linked_output = join(source, 'out', 'linked');

		mkdirSync(linked_output, { recursive: true });
		symlinkSync(outside, join(linked_output, 'js'), 'dir');

		const linked = await renderWithCopies(
			'/js/app.js',
			'[/js/app.js]\nreplace "debug = true" "debug = false"',
			{ source, output: linked_output }
		);

		assert.equal(linked.html.includes('<script src="/js/app.js">'), true, 'the tag keeps its URL');
		assert.equal(linked.logged.some((line) => line.includes('would be written outside')), true, 'the reason is logged');
	});

	it('a source file that is not valid UTF-8 is not copied, and one line is logged', async () =>
	{
		writeFileSync(join(source, 'js', 'bin.js'), new Uint8Array([0x63, 0xFF]));

		const binary = await renderWithCopies('/js/bin.js', '[/js/bin.js]\nreplace "c" "d"', { source });

		await binary.handler(getRequest('/'));
		assert.equal(binary.html.includes('<script src="/js/bin.js">'), true, 'the tag keeps its URL');
		assert.equal(
			binary.logged.filter((line) => line.endsWith('because it is not valid UTF-8.')).length,
			1,
			'one line is logged for two pages'
		);
	});
});


mkdirSync(join(source, 'css'));
writeFileSync(join(source, 'css', 'style.css'), 'a { color: red }\n');
writeFileSync(join(source, 'js', 'sub.min.js'), 'const debug = true;\n');

const sections_page = '<html><head><link rel="stylesheet" href="/css/style.css"></head>'
	+ '<body><script src="/js/sub.js"></script></body></html>';

const first_plan = '[/css/style.css]\nreplace "red" "blue"\n\n'
	+ '[/js/sub.js]\nreplace "debug = true" "debug = false"\nsubstitute "/js/sub.min.js"';

const second_plan = '[/css/style.css]\nreplace "a {" "b {"';

const sections_config: IConfig = {
	hosts: ['example.com'],
	plans: { first: first_plan, second: second_plan },
	targets: [{ path: '/', plans: ['first', 'second'] }],
	copies: { source },
	log: () => {},
};

describe('the copies of merged sections', () =>
{
	const sections_handler = getSectionsHandler(sections_config);

	// The page with the copies, the URL path of the copy of the substitute /js/sub.min.js in it,
	// and the URL path of the merged copy of /css/style.css.
	let sections_html = '';
	let substitute_copy_url_path = '';
	let merged_copy_url_path = '';

	before(async () =>
	{
		sections_html = await (await sections_handler(getRequest('/'))).text();
		substitute_copy_url_path = /\/js\/sub\.min\.perfpatch-[0-9a-f]{16}\.js/.exec(sections_html)?.[0] ?? '';
		merged_copy_url_path = /\/css\/style\.perfpatch-[0-9a-f]{16}-[0-9a-f]{16}\.css/.exec(sections_html)?.[0] ?? '';
	});

	it('a section with a substitute gets a copy of the file of its substitute, beside that file', () =>
	{
		assert.equal(substitute_copy_url_path !== '' && sections_html.includes('<script src="' + substitute_copy_url_path + '">'), true);
	});

	it('a GET of the copy of the substitute returns that file after the replaces', async () =>
	{
		const substitute_copy = await sections_handler(getRequest(substitute_copy_url_path));

		assert.deepEqual(
			[substitute_copy.status, await substitute_copy.text()],
			[200, 'const debug = false;\n']
		);
	});

	it('two plans that replace in one file give one copy, beside that file', () =>
	{
		const merged_link = '<link rel="stylesheet" href="' + merged_copy_url_path + '">';

		assert.equal(merged_copy_url_path !== '' && sections_html.includes(merged_link), true);
	});

	it('a GET of the merged copy returns the file after the replaces of both plans, in list order, as text/css', async () =>
	{
		const merged_copy = await sections_handler(getRequest(merged_copy_url_path));

		assert.deepEqual(
			[merged_copy.status, merged_copy.headers.get('content-type'), await merged_copy.text()],
			[200, 'text/css; charset=utf-8', 'b { color: blue }\n']
		);
	});

	it('an adapter that did not render the page serves it from the plans', async () =>
	{
		const fresh_copy = await getSectionsHandler(sections_config)(getRequest(merged_copy_url_path));

		assert.deepEqual(
			[fresh_copy.status, await fresh_copy.text()],
			[200, 'b { color: blue }\n']
		);
	});

	it('a copy name whose second rule is gone is redirected to its original', async () =>
	{
		const first_handler = getSectionsHandler({
			...sections_config,
			plans: { first: first_plan },
			targets: [{ path: '/', plans: ['first'] }],
		});

		const without_second = await first_handler(getRequest(merged_copy_url_path));

		assert.deepEqual(
			[without_second.status, without_second.headers.get('location')],
			[302, '/css/style.css']
		);
	});

	it('a copy name with the hash of a rule of another host is redirected to its original', async () =>
	{
		// The tag pass never merges a rule of another host with the rules of the site, so a name
		// that mixes their hashes does not have a copy.
		const cdn_plan = '[https://cdn.example.org/css/style.css]\nreplace "x" "y"';
		const cdn_compiled = Compiler.compile(cdn_plan, { hosts: ['example.com'] });
		const style_stat = statSync(join(source, 'css', 'style.css'));

		assert.ok(!isFailure(cdn_compiled));

		const cdn_rule = cdn_compiled.compiled.rules[0];

		assert.ok(cdn_rule !== undefined);

		const cdn_hash = CopyRules.getRuleHash('/css/style.css', cdn_rule, style_stat.size + ':' + style_stat.mtimeMs);
		const first_hash = /perfpatch-([0-9a-f]{16})/.exec(merged_copy_url_path)?.[1] ?? '';
		const mixed_handler = getSectionsHandler({ ...sections_config, plans: { first: first_plan, second: second_plan, cdn: cdn_plan } });
		const mixed_hosts = await mixed_handler(getRequest('/css/style.perfpatch-' + first_hash + '-' + cdn_hash + '.css'));

		assert.deepEqual(
			[mixed_hosts.status, mixed_hosts.headers.get('location')],
			[302, '/css/style.css']
		);
	});

	it('with copies.output, the folder contains the merged copy under its URL path', async () =>
	{
		const sections_output = join(source, 'out', 'sections');

		await getSectionsHandler({ ...sections_config, copies: { source, output: sections_output } })(getRequest('/'));

		const merged_file = join(sections_output, merged_copy_url_path);

		const merged_written = merged_copy_url_path !== '' && existsSync(merged_file)
			? readFileSync(merged_file, 'utf8')
			: null;

		assert.equal(merged_written, 'b { color: blue }\n');
	});

	it('a copy whose file changed is redirected to that file', async () =>
	{
		writeFileSync(join(source, 'js', 'sub.min.js'), 'const debug = true; // changed\n');

		const changed_copy = await sections_handler(getRequest(substitute_copy_url_path));

		assert.deepEqual(
			[changed_copy.status, changed_copy.headers.get('location')],
			[302, '/js/sub.min.js']
		);
	});
});


function getHtmlResponse(status = 200, headers: Record<string, string> = {}, body: string | Uint8Array = page): Response
{
	return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
}


function getRequest(path: string, headers: Record<string, string> = {}): Request
{
	return new Request('https://example.com' + path, { headers });
}


// Reads the report of a response: the value of its X-PerfPatch header.
function getReport(response: Response): string | null
{
	return response.headers.get('x-perfpatch');
}


// Wraps a handler that serves sections_page for `/` and a 404 for any other path, with an adapter
// of `config`.
function getSectionsHandler(config: IConfig): FetchHandler
{
	return new Fetch(config).wrapFetch(async (request: Request) =>
	{
		if (new URL(request.url).pathname === '/')
			return getHtmlResponse(200, {}, sections_page);

		return new Response('not found', { status: 404 });
	});
}


interface IRenderedPage
{
	html: string;

	// The lines that the adapter logged.
	logged: string[];

	handler: FetchHandler;
}


// Renders a page with one script tag of url_path through an adapter that has `copies` and the one
// plan plan_text, and returns the page, the lines that the adapter logged and its handler.
async function renderWithCopies(url_path: string, plan_text: string, copies: ICopiesConfig): Promise<IRenderedPage>
{
	const logged: string[] = [];

	const handler = new Fetch({
		hosts: ['example.com'],
		plans: { app: plan_text },
		targets: [{ path: '/', plans: ['app'] }],
		copies,
		log: (line) => { logged.push(line); },
	}).wrapFetch(async (request: Request) =>
	{
		if (new URL(request.url).pathname === '/')
			return getHtmlResponse(200, {}, '<html><head></head><body><script src="' + url_path + '"></script></body></html>');

		return new Response('not found', { status: 404 });
	});

	return { html: await (await handler(getRequest('/'))).text(), logged, handler };
}
