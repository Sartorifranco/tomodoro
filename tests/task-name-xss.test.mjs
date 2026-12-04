/**
 * Security spec for task names in the statistics chart.
 *
 * These tests exercise the real page: Restore Backup, the new-task form,
 * localStorage reload, and loadStatistics. They fail while a task name is
 * assigned to an SVG <title> with innerHTML, and they pass once that name is
 * text and restore only keeps a string name no longer than the new-task field,
 * plus the duration and timestamp.
 *
 * Run:
 *   npm install
 *   npx playwright install chromium
 *   npm test
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HTML_NAME = "<img src=x onerror=__x=1>";
const SINK_NAME =
	`<img src=x onerror="window.__xss=1;window.__tasks=localStorage.getItem('pomo-tasks');localStorage.setItem('pomo-rewritten','1');indexedDB.open('pomo-db').onsuccess=e=>{const db=e.target.result;db.transaction('records').objectStore('records').getAll().onsuccess=ev=>{window.__records=ev.target.result}}">`;

const types = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".png": "image/png",
	".webmanifest": "application/manifest+json",
};

let server;
let origin;
let browser;

before(async () => {
	server = createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const path = url.pathname === "/" ? join(root, "index.html") : join(root, decodeURIComponent(url.pathname));
		try {
			const body = await readFile(path);
			res.writeHead(200, { "content-type": types[extname(path)] || "application/octet-stream" });
			res.end(body);
		} catch {
			res.writeHead(404);
			res.end("not found");
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${server.address().port}/`;
	browser = await chromium.launch({ headless: true });
});

after(async () => {
	await browser?.close();
	if (server) await new Promise((resolve) => server.close(resolve));
});

function backupFile(records) {
	return {
		name: "tomodorobackup.json",
		mimeType: "application/json",
		buffer: Buffer.from(JSON.stringify(records)),
	};
}

async function newPage() {
	const context = await browser.newContext();
	const page = await context.newPage();
	page.on("dialog", (dialog) => dialog.accept());
	return { context, page };
}

async function dismissIntro(page) {
	await page.goto(origin);
	await page.click("#closeintro");
	await page.waitForFunction(() => {
		const select = document.querySelector("#task-select");
		return select && [...select.options].some((option) => option.value === "Default Task");
	});
}

async function taskNameLimit(page) {
	const limit = await page.locator("#new-task-name").getAttribute("maxlength");
	assert.match(limit ?? "", /^\d+$/);
	return Number(limit);
}

async function restoreBackup(page, records) {
	await page.click("#menubtn");
	const dialog = page.waitForEvent("dialog");
	await page.setInputFiles("#backup-restore", backupFile(records));
	await dialog;
	await page.click("#menubtn");
}

async function openStatistics(page) {
	await page.click("#statbtn");
	await page.waitForFunction(() => document.querySelector("#pie svg title") !== null);
	await page.selectOption("#stat-time-select", "all");
	await page.waitForFunction(() => document.querySelector("#pie svg title") !== null);
	// The exfiltration payload reads IndexedDB from the image error handler.
	// Wait long enough for that request to finish so a still-vulnerable page
	// cannot pass by being asserted too early.
	await page.waitForTimeout(800);
}

async function chartEvidence(page, taskName) {
	return page.evaluate((taskName) => {
		const path = [...document.querySelectorAll("#pie svg path")].find((node) => node.dataset.task === taskName);
		const title = path ? path.querySelector("title") : null;
		return {
			found: Boolean(path && title),
			childCount: title ? title.children.length : null,
			childNames: title ? [...title.children].map((child) => child.tagName) : [],
			text: title ? title.textContent : null,
			xss: window.__x === 1 || window.__xss === 1,
			stolenTasks: window.__tasks ?? null,
			stolenRecords: window.__records ?? null,
			rewritten: localStorage.getItem("pomo-rewritten"),
		};
	}, taskName);
}

function assertRenderedAsText(evidence, taskName) {
	assert.deepEqual(
		{
			found: evidence.found,
			childCount: evidence.childCount,
			childNames: evidence.childNames,
			textStartsWithName: typeof evidence.text === "string" && evidence.text.startsWith(taskName),
			xss: evidence.xss,
			stolenTasks: evidence.stolenTasks,
			stolenRecords: evidence.stolenRecords,
			rewritten: evidence.rewritten,
		},
		{
			found: true,
			childCount: 0,
			childNames: [],
			textStartsWithName: true,
			xss: false,
			stolenTasks: null,
			stolenRecords: null,
			rewritten: null,
		}
	);
}

async function storedTasks(page) {
	return page.evaluate(() => JSON.parse(localStorage.getItem("pomo-tasks")));
}

async function storedRecords(page) {
	return page.evaluate(
		() =>
			new Promise((resolve, reject) => {
				const request = indexedDB.open("pomo-db");
				request.onerror = () => reject(request.error);
				request.onsuccess = () => {
					const db = request.result;
					const read = db.transaction("records", "readonly").objectStore("records").getAll();
					read.onerror = () => reject(read.error);
					read.onsuccess = () => {
						db.close();
						resolve(read.result);
					};
				};
			})
	);
}

test("a task name at the new-task limit is kept and rendered as text", async () => {
	const { context, page } = await newPage();
	try {
		await dismissIntro(page);
		const limit = await taskNameLimit(page);
		assert.equal(HTML_NAME.length, limit);
		const plain = "R".repeat(limit);
		const stamp = Date.now();
		await restoreBackup(page, [
			{ n: plain, t: 15, d: stamp, note: "drop-me" },
			{ n: HTML_NAME, t: 25, d: stamp + 1, note: "drop-me" },
		]);

		const tasks = await storedTasks(page);
		assert.ok(tasks.includes(plain));
		assert.ok(tasks.includes(HTML_NAME));
		assert.ok(tasks.every((task) => typeof task === "string"));

		const before = await page.evaluate(() => window.__x === 1 || window.__xss === 1);
		assert.equal(before, false);
		const row = page.locator(".task-name", { hasText: HTML_NAME });
		assert.equal(await row.evaluate((node) => node.children.length), 0);
		assert.equal(await row.innerText(), HTML_NAME);

		await openStatistics(page);
		assertRenderedAsText(await chartEvidence(page, HTML_NAME), HTML_NAME);
		assertRenderedAsText(await chartEvidence(page, plain), plain);

		const records = await storedRecords(page);
		for (const name of [plain, HTML_NAME]) {
			const record = records.find((item) => item.n === name);
			assert.ok(record, `missing record for ${name}`);
			assert.deepEqual(Object.keys(record).sort(), ["d", "n", "t"]);
		}
	} finally {
		await context.close();
	}
});

test("a restored html task name does not run when statistics are opened again", async () => {
	const { context, page } = await newPage();
	try {
		await dismissIntro(page);
		const limit = await taskNameLimit(page);
		assert.ok(HTML_NAME.length <= limit);
		const stamp = Date.now();
		await restoreBackup(page, [{ n: HTML_NAME, t: 25, d: stamp }]);
		assert.ok((await storedTasks(page)).includes(HTML_NAME));

		const again = await context.newPage();
		again.on("dialog", (dialog) => dialog.accept());
		await again.goto(origin);
		await again.waitForFunction(
			(name) => {
				const select = document.querySelector("#task-select");
				return select && [...select.options].some((option) => option.value === name);
			},
			HTML_NAME
		);
		await openStatistics(again);
		assertRenderedAsText(await chartEvidence(again, HTML_NAME), HTML_NAME);
		const records = await storedRecords(again);
		const record = records.find((item) => item.n === HTML_NAME);
		assert.ok(record);
		assert.equal(record.t, 25);
		assert.equal(record.d, stamp);
		assert.deepEqual(Object.keys(record).sort(), ["d", "n", "t"]);
	} finally {
		await context.close();
	}
});

test("restore drops names longer than the new-task field before they reach the chart", async () => {
	const { context, page } = await newPage();
	try {
		await dismissIntro(page);
		const limit = await taskNameLimit(page);
		const plain = "A".repeat(limit + 1);
		assert.ok(SINK_NAME.length > limit);
		const stamp = Date.now();
		await restoreBackup(page, [
			{ n: plain, t: 10, d: stamp },
			{ n: SINK_NAME, t: 25, d: stamp + 1 },
		]);
		await openStatistics(page);

		const tasks = await storedTasks(page);
		const sink = await chartEvidence(page, SINK_NAME);
		const longPlain = await chartEvidence(page, plain);
		assert.deepEqual(
			{
				storedPlain: tasks.includes(plain),
				storedSink: tasks.includes(SINK_NAME),
				everyNameIsShortText: tasks.every((task) => typeof task === "string" && task.length <= limit),
				sinkFound: sink.found,
				plainFound: longPlain.found,
				xss: sink.xss || longPlain.xss,
				stolenTasks: sink.stolenTasks,
				stolenRecords: sink.stolenRecords,
				rewritten: sink.rewritten,
			},
			{
				storedPlain: false,
				storedSink: false,
				everyNameIsShortText: true,
				sinkFound: false,
				plainFound: false,
				xss: false,
				stolenTasks: null,
				stolenRecords: null,
				rewritten: null,
			}
		);
	} finally {
		await context.close();
	}
});

test("restore drops a non-string task name so it cannot be stringified into html", async () => {
	const { context, page } = await newPage();
	try {
		await dismissIntro(page);
		const stamp = Date.now();
		await restoreBackup(page, [
			{ n: [HTML_NAME], t: 8, d: stamp },
			{ n: 12345, t: 9, d: stamp + 1 },
			{ n: { text: HTML_NAME }, t: 10, d: stamp + 2 },
			{ n: null, t: 11, d: stamp + 3 },
		]);
		await openStatistics(page);

		const tasks = await storedTasks(page);
		const evidence = await chartEvidence(page, HTML_NAME);
		const records = await storedRecords(page);
		assert.deepEqual(
			{
				storedTasks: tasks,
				chartFound: evidence.found,
				xss: evidence.xss,
				recordNames: records.map((record) => record.n),
			},
			{
				storedTasks: ["Default Task"],
				chartFound: false,
				xss: false,
				recordNames: [],
			}
		);
	} finally {
		await context.close();
	}
});

test("a name entered in the new-task form is text in the statistics chart", async () => {
	const { context, page } = await newPage();
	try {
		await dismissIntro(page);
		const limit = await taskNameLimit(page);
		assert.ok(HTML_NAME.length <= limit);
		await page.click("#managetaskbtn");
		await page.fill("#new-task-name", HTML_NAME);
		await page.click("#new-task-btn");
		assert.ok((await storedTasks(page)).includes(HTML_NAME));
		await page.click("#closetasks");
		await openStatistics(page);
		assertRenderedAsText(await chartEvidence(page, HTML_NAME), HTML_NAME);
	} finally {
		await context.close();
	}
});

test("a task name already stored in the browser is text and cannot read or rewrite storage", async () => {
	const { context, page } = await newPage();
	try {
		const stamp = Date.now();
		await context.addInitScript(
			({ name, stamp }) => {
				localStorage.setItem("pomo-version", "1");
				localStorage.setItem("pomo-tasks", JSON.stringify(["Default Task", name]));
				return new Promise((resolve, reject) => {
					const request = indexedDB.open("pomo-db", 1);
					request.onerror = () => reject(request.error);
					request.onupgradeneeded = () => {
						const store = request.result.createObjectStore("records", { keyPath: "d" });
						store.createIndex("task", "n", { unique: false });
					};
					request.onsuccess = () => {
						const db = request.result;
						const tx = db.transaction("records", "readwrite");
						tx.objectStore("records").put({ t: 25, d: stamp, n: name });
						tx.oncomplete = () => {
							db.close();
							resolve();
						};
						tx.onerror = () => reject(tx.error);
					};
				});
			},
			{ name: SINK_NAME, stamp }
		);
		await page.goto(origin);
		await page.waitForFunction(
			(name) => {
				const select = document.querySelector("#task-select");
				return select && [...select.options].some((option) => option.value === name);
			},
			SINK_NAME
		);
		await openStatistics(page);
		assertRenderedAsText(await chartEvidence(page, SINK_NAME), SINK_NAME);
		assert.equal(await page.evaluate(() => localStorage.getItem("pomo-rewritten")), null);
		const tasks = await storedTasks(page);
		assert.deepEqual(tasks, ["Default Task", SINK_NAME]);
	} finally {
		await context.close();
	}
});
