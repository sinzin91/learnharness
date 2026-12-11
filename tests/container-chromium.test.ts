import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

// GIG-469: the Linux container has no Electron helper, so demo verification
// depends on a system Chromium inside the runtime image.
const dockerfile = fs.readFileSync(path.join(process.cwd(), "deploy", "Dockerfile"), "utf8");
const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));

test("runtime image installs Chromium for demo verification", () => {
	assert.match(runtime, /apt-get install[^\n]*(\\\n[^\n]*)*\bchromium\b/);
});

test("runtime image points CHROME_PATH at the installed Chromium", () => {
	assert.match(runtime, /CHROME_PATH=\/usr\/bin\/chromium/);
});
