[private]
dev:
    direnv exec . npm run dev

[private]
build:
    npm run build

[private]
test:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . test

[private]
test-ci:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . test-ci

[doc("Run one test file or an exact case in that file.")]
test-file file case="":
    @ai-test-focus --runner vitest --file {{quote(file)}} {{if case == "" { "" } else { "--case " + quote(case) }}}

[private]
test-commit:
    @ai-review-ci local-check --scope staged

[private]
test-push:
    @ai-review-ci local-check --scope push
