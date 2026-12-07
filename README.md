# @perfpatch/fetch

`@perfpatch/fetch` applies optimization plans written in [PXDL](https://pagegym.com/pxdl). It runs
on every runtime that has `Request` and `Response` and follows the Fetch API: Astro middleware, a
Cloudflare Worker, Hono, Deno Fresh, Bun, etc.


## Astro middleware example

`src/middleware.js`

```js
import { Fetch } from '@perfpatch/fetch';

const perfpatch = new Fetch({
	hosts: ['example.com', 'www.example.com'],
	plans: 'plans',
	copies: { source: 'public', output: 'dist' },
	targets: [
		{ path: '/', plans: ['home'] },
		{ route: '/products/[id]', plans: ['product'] },
	],
});

export const onRequest = (context, next) => perfpatch.respond(context.request, next, { route: context.routePattern });
```

- `plans/` contains one `.pxdl` file for each plan.
- `hosts` lists the hostnames of the site, so a resource section such as `[/js/app.js]` also matches `https://www.example.com/js/app.js`.
- `targets` allows you to specify what plans to apply to which pages.


## About

Home page: https://perfpatch.com
PXDL: https://pagegym.com/pxdl
