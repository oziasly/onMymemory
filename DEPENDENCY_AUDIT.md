# Dependency Audit

Last checked: 2026-06-26

## Command

```bash
npm audit --registry=https://mirrors.cloud.tencent.com/npm/
```

## Result

Current result:

```text
found 0 vulnerabilities
```

## Remediation Applied

Initial audit reported five findings through the dev test chain:

- `vitest`: critical direct dev dependency finding.
- `vite`: high transitive finding through `vitest`.
- `vite-node`, `@vitest/mocker`, `esbuild`: moderate transitive findings.

Remediation:

- Upgraded `vitest` from `^2.1.8` to `^4.1.9`.
- Did not run `npm audit fix --force`.
- Verified the major test-tool upgrade with:

```bash
npm run build
npm test
npm audit --registry=https://mirrors.cloud.tencent.com/npm/
```

## Notes

The findings were in the development test toolchain, not runtime NexusMemory dependencies. The upgrade was still applied because the direct `vitest` advisory included a critical severity issue.
