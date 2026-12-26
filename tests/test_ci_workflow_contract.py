"""Keep browser caches ABI-safe and avoid repeating expensive CI setup."""

from pathlib import Path

CI = (Path(__file__).parents[1] / ".github/workflows/ci.yml").read_text()


def step(name):
    marker = f"      - name: {name}\n"
    assert marker in CI, f"Missing CI step: {name}"
    return CI.split(marker, 1)[1].split("\n      - ", 1)[0]


def test_runner_is_pinned_and_total_minutes_are_bounded():
    assert "runs-on: ubuntu-24.04" in CI
    assert "timeout-minutes: 15" in CI


def test_browser_cache_separates_os_arch_and_playwright_version():
    metadata = step("Resolve browser cache identity")
    assert "/etc/os-release" in metadata
    assert "os=$ID-$VERSION_ID" in metadata
    assert 'require("playwright-core/package.json").version' in metadata
    cache = step("Cache Playwright browsers")
    assert "browsers-v3-${{ steps.browsers.outputs.os }}-${{ runner.arch }}-" in cache
    assert "${{ steps.browsers.outputs.playwright }}" in cache
    # Partial restores may cross versions, never OS releases or architectures.
    assert "restore-keys: browsers-v3-${{ steps.browsers.outputs.os }}-${{ runner.arch }}-" in cache


def test_browser_download_is_skipped_only_for_an_exact_cache_hit():
    download = step("Install browsers")
    assert "steps.playwright-cache.outputs.cache-hit != 'true'" in download
    assert "node node_modules/playwright-core/cli.js install webkit chromium" in download
    dependencies = step("Install browser OS dependencies")
    assert "cache-hit" not in dependencies  # Binaries are cached, system packages are not.
    assert "install-deps webkit chromium" in dependencies
    assert "--with-deps" not in CI  # Do not invoke apt again.


def test_both_browsers_launch_before_the_expensive_suite():
    preflight = step("Check browser launches")
    assert 'require("playwright-core")' in preflight
    assert '["webkit", "chromium"]' in preflight
    assert ".launch({ timeout: 10_000 })" in preflight
    assert "await browser.close()" in preflight
    assert "timeout-minutes: 1" in preflight
    assert CI.index("name: Check browser launches") < CI.index("name: Run full verification")
    assert "run: just check" in step("Run full verification")


def test_every_push_runs_exactly_one_kind_of_check():
    """A data commit skips browsers and code tests; anything else runs them all."""
    assert "fetch-depth: 0" in CI
    assert "if: steps.scope.outputs.scope != 'data'" in step("Run full verification")
    data = step("Check schedule data")
    assert "if: steps.scope.outputs.scope == 'data'" in data
    assert "run: just check-data" in data
    for name in ("Install browser OS dependencies", "Install browsers", "Check browser launches"):
        assert "steps.scope.outputs.scope != 'data'" in step(name)
    justfile = (Path(__file__).parents[1] / "justfile").read_text()
    recipe = justfile.split("\ncheck-data:", 1)[1].split("\n\n", 1)[0]
    assert "npm run build" in recipe
    choose = step("Choose checks")
    assert '[ "$GITHUB_EVENT_NAME" = push ] || base=""' in choose  # Pull requests always run everything.


def test_ci_runs_on_automation_branches_promotion_waits_for():
    assert "auto/schedules/**" in CI.split("\npermissions:", 1)[0]
