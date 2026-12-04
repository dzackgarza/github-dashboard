[private]
dev:
    npm run dev

[private]
build:
    npm run build

[private]
test:
    npm run lint
    npm run test:unit
    npm run test:e2e

[doc("Run one test file or an exact case in that file.")]
test-file file case="":
    @ai-test-focus --runner vitest --file {{quote(file)}} {{if case == "" { "" } else { "--case " + quote(case) }}}

[private]
test-commit:
    @ai-review-ci local-check --scope staged

[private]
test-push:
    @ai-review-ci local-check --scope push

[private]
_ci-worker-node:
    npm ci
    bunx playwright install --with-deps
