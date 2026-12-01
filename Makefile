.PHONY: doctor bootstrap lint typecheck architecture test verify supply-chain hooks
doctor:
	@node -e "const f=require('node:fs');if(process.versions.node!==f.readFileSync('.node-version','utf8').trim())throw Error('Use Node from .node-version')"
	@test "pnpm@$$(pnpm --version)" = "$$(node -p "require('./package.json').packageManager")" || (echo 'Use pnpm from packageManager' >&2; exit 1)

bootstrap: doctor
	pnpm install --frozen-lockfile --ignore-scripts

lint: check-imports
	node harness/workspace.ts
	NX_DAEMON=false node_modules/.bin/nx graph --file=dist/import-project-graph.json
	NX_DAEMON=false node_modules/.bin/eslint . --max-warnings 0

typecheck:
	node_modules/.bin/tsc --project tools/tsconfig.json
	node_modules/.bin/tsc --project tsconfig.json
	node_modules/.bin/tsc --project apps/web-e2e/tsconfig.json

architecture:
	node harness/boundaries.ts
	node harness/workspace.ts
	node harness/ownership.ts
	node harness/assets.ts

test:
	sh harness/test.sh

verify: doctor check-imports contracts-check lint typecheck architecture test component-test build

supply-chain: doctor
	node harness/supply-chain.ts

hooks:
	git config --local core.hooksPath .githooks

.PHONY: build browser-test guide
build:
	NX_DAEMON=false node_modules/.bin/nx run console:build --output-style=stream
	node harness/assets.ts --distribution

browser-test:
	node_modules/.bin/playwright test -c apps/web-e2e/playwright.config.ts

guide:
	node tools/user-guide/generate.mjs

.PHONY: component-test
component-test:
	rm -f dist/angular-tests.json
	node_modules/.bin/ng test console --watch=false
	node scripts/angular-accounting.ts

.PHONY: stack-admission
stack-admission:
	node_modules/.bin/ng build console --browser=apps/web-e2e/admission/main.ts --ts-config=apps/web-e2e/admission/tsconfig.json --output-path=dist/admission
	node_modules/.bin/playwright test -c apps/web-e2e/admission/playwright.config.ts

.PHONY: harness-self-test
harness-self-test:
	node scripts/harness-self-test.mjs


.PHONY: contracts-check contracts-generate
contracts-check:
	sh scripts/contracts-offline.sh --permission --allow-fs-read=. --allow-fs-read="$$(realpath node_modules)" --allow-child-process scripts/contracts-generate.mjs

contracts-generate:
	sh scripts/contracts-offline.sh --permission --allow-fs-read=. --allow-fs-read="$$(realpath node_modules)" --allow-fs-write=src/generated --allow-child-process scripts/contracts-generate.mjs --write

.PHONY: console-release console-isolation-check console-image
console-release: build
	node scripts/package-console.ts

console-isolation-check: doctor
	node scripts/check-console-isolation.ts

console-image: console-release
	@set -eu; \
	test -z "$$(git status --porcelain)" || { echo "Build the image from a clean Git checkout." >&2; exit 1; }; \
	archive="dist/releases/perfeng-console-$$(node -p "require('./package.json').version").tar.gz"; \
	revision="$$(git rev-parse HEAD)"; \
	archive_sha="$$(sha256sum "$$archive" | cut -d' ' -f1)"; \
	image="perfeng-console:review-$$revision"; \
	docker build --platform linux/amd64 --build-arg "SOURCE_REVISION=$$revision" \
	  --build-arg "CONSOLE_ARCHIVE_SHA256=$$archive_sha" --tag "$$image" .; \
	mkdir -p dist/oci; \
	docker image inspect --format '{{.Id}} {{.Architecture}} {{json .Config.Labels}}' "$$image" > dist/oci/image.txt; \
	docker image save --output dist/oci/perfeng-console-image.tar "$$image"; \
	cd dist/oci; sha256sum perfeng-console-image.tar > SHA256SUMS

.PHONY: check-imports
check-imports:
	node harness/check-imports.ts

.PHONY: contracts-shadow
contracts-shadow:
	@$(MAKE) --no-print-directory contracts-check >/dev/null
	@sh scripts/contracts-offline.sh scripts/contracts.ts "$(CONTRACTS_SHADOW_ASSETS)" "$(CONTRACTS_BOOTSTRAP)" "$(CONTRACTS_VERIFIER)" "$(CONTRACTS_CONTROL_PLANE_RECEIPT)"

.PHONY: contracts-update-check contracts-restore-check
contracts-update-check:
	@test -n "$(CONTRACTS_STAGING_TARGET)"
	@$(MAKE) --no-print-directory contracts-check >/dev/null
	@sh scripts/contracts-offline.sh scripts/contracts.ts "$(CONTRACTS_SHADOW_ASSETS)" "$(CONTRACTS_BOOTSTRAP)" "$(CONTRACTS_VERIFIER)" "$(CONTRACTS_CONTROL_PLANE_RECEIPT)" --target "$(CONTRACTS_STAGING_TARGET)"

contracts-restore-check:
	@test -n "$(CONTRACTS_STAGING_TARGET)" && test -n "$(CONTRACTS_ROLLBACK_SNAPSHOT)"
	@$(MAKE) --no-print-directory contracts-check >/dev/null
	@sh scripts/contracts-offline.sh scripts/contracts.ts "$(CONTRACTS_SHADOW_ASSETS)" "$(CONTRACTS_BOOTSTRAP)" "$(CONTRACTS_VERIFIER)" "$(CONTRACTS_CONTROL_PLANE_RECEIPT)" --target "$(CONTRACTS_STAGING_TARGET)" --rollback "$(CONTRACTS_ROLLBACK_SNAPSHOT)"

.PHONY: identity-jwt-qualification
identity-jwt-qualification: doctor
	pnpm --dir tools/qualification/identity-jwt install --ignore-workspace --frozen-lockfile --ignore-scripts --offline
	node_modules/.bin/tsc --project tools/qualification/identity-jwt/tsconfig.json
	node --test --test-isolation=none --test-reporter=tap tools/qualification/identity-jwt/qualification.test.ts tools/qualification/identity-jwt/delegated.test.ts tools/qualification/identity-jwt/pair.test.ts tools/qualification/identity-jwt/jwks.test.ts

.PHONY: signing-key-wire-qualification
signing-key-wire-qualification: doctor
	pnpm --dir tools/qualification/identity-jwt install --ignore-workspace --frozen-lockfile --ignore-scripts --offline
	pnpm --dir tools/qualification/effect-node install --ignore-workspace --frozen-lockfile --ignore-scripts --offline
	node_modules/.bin/tsc --project tools/qualification/effect-node/tsconfig.json
	node --test --test-isolation=none --test-reporter=tap tools/qualification/effect-node/parity.test.ts tools/qualification/effect-node/signing-key-get.test.ts tools/qualification/effect-node/signing-key-source.test.ts tools/qualification/effect-node/signing-key-cache.test.ts tools/qualification/effect-node/signing-key-resolver.test.ts tools/qualification/effect-node/code-pair-verifier.test.ts tools/qualification/effect-node/code-pair-cli.test.ts tools/qualification/effect-node/cache-rotation-cli.test.ts
	python3 -B tools/qualification/effect-node/keycloak_runner_test.py
