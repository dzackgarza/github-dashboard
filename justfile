dev:
    direnv exec . npm run dev

build:
    npm run build

test:
    bun run lint
    bun run test:unit
    bun run test:e2e

test-ci:
    @just test

# Run the fast commit check; the commit hook runs this
test-commit:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . test-commit

# Run the fast push check; the push hook runs this
test-push:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . test-push
