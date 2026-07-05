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
