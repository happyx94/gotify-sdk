# Contributing

Bug reports and PRs are welcome. Small focused PRs are easiest to review.

## Before you start

- For a new endpoint or a behavior change, open an issue first so we can agree on the shape.
- Issues labeled `good first issue` are small and have the relevant code and docs linked.
- Please link the Gotify source or its [API spec](https://github.com/gotify/server/blob/master/docs/spec.json)
  for any endpoint or field you add or change. The client is written for Gotify 3.

## Running the checks

Node 18 is the oldest supported version. CI runs these on every push:

```sh
npm ci
npm run build
npm run typecheck
npm test
```

Unit tests use a fake `fetch` (see `test/helpers.mjs`), so they need no server. Add a test for every
method or option you touch. CI also runs `integration/gotify.test.mjs` against a real Gotify 3.2.0
server in Docker; you can run it locally with `npm run test:integration` and the env vars at the top
of that file.

The package has no runtime dependencies. Please keep it that way.

## Other ports

The same client exists for [Go](https://github.com/happyx94/gotify-sdk-go). You don't need to port
your change. If it changes behavior, say so in the PR and I'll carry it over so both stay in step.

## Releases

Add a line for your change at the top of `CHANGELOG.md` under an `Unreleased` heading. Releases
are tagged from `main`.

## Security

Please report security problems privately, as described in [SECURITY.md](SECURITY.md).
