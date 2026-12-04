#!/usr/bin/env node
'use strict';

/**
 * Instagram follower crawler.
 *
 *   node crawl.js https://www.instagram.com/your_name/
 *
 * Opens a browser, goes to the profile, clicks "Followers", scrolls the list to the
 * end and saves everyone. Each run is compared with the previous run, so you see who
 * unfollowed you and who's new.
 *
 * Instagram only shows follower lists to logged-in users, so the first run asks you
 * to log in inside the browser window. The login is remembered in ./browser-profile.
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const HERE = __dirname;
const PROFILE_DIR = path.join(HERE, 'browser-profile');
const SNAP_DIR = path.join(HERE, 'snapshots');
const LOG_FILE = path.join(SNAP_DIR, 'changes.log');

// XPaths from DevTools: the profile's "followers" link, and the scrollable list in the popup.
// If Instagram changes its layout, the code falls back to text / dialog based lookups.
const FOLLOWERS_LINK_XPATH =
	'/html/body/div[1]/div/div/div[2]/div/div/div[1]/div[2]/div[2]/section/main/div/div/header/div/section[2]/div[1]/div[3]/div[2]/a';
const LIST_XPATH =
	'/html/body/div[5]/div[2]/div/div[1]/div/div[2]/div/div/div/div/div/div/div[2]/div/div/div[2]/div';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.floor(Math.random() * (b - a));
const fmtDate = (iso) =>
	new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

// ------------------------------------------------------------------ browser

async function openBrowser(headless) {
	const opts = { headless, viewport: { width: 1200, height: 900 } };
	try {
		return await chromium.launchPersistentContext(PROFILE_DIR, {
			...opts,
			channel: 'chrome'
		}); // your installed Chrome
	} catch {
		return await chromium.launchPersistentContext(PROFILE_DIR, opts); // Playwright's bundled Chromium
	}
}

async function isLoggedIn(context, origin) {
	const cookies = await context.cookies(origin);
	return cookies.some((c) => c.name === 'sessionid' && c.value);
}

async function ensureLoggedIn(context, page, origin, headless) {
	if (await isLoggedIn(context, origin)) return;
	if (headless) {
		throw new Error(
			'Not logged in yet. Run once without --headless and log in in the browser window.'
		);
	}
	await page.goto(`${origin}/accounts/login/`, {
		waitUntil: 'domcontentloaded'
	});
	console.log(
		'\n>>> Please log in to Instagram in the browser window that just opened.'
	);
	console.log(
		'    (Only needed once. The script continues by itself when you are in.)\n'
	);
	const deadline = Date.now() + 10 * 60_000;
	while (!(await isLoggedIn(context, origin))) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for login.');
		await sleep(2000);
	}
	console.log('Logged in.');
	await sleep(3000); // let Instagram finish its post-login redirects ("save login info?" etc.)
}

// ------------------------------------------------------------------ crawl

async function crawlFollowers(page, origin, username) {
	const fromNetwork = new Map(); // id -> follower  (Instagram's own JSON responses: most reliable)
	const fromPage = new Map(); // username -> follower  (read from the list on screen: fallback)
	let reachedEnd = false;

	// While we scroll, the page itself downloads the list in chunks. Read those chunks.
	page.on('response', async (res) => {
		if (!/\/friendships\/\d+\/followers\//.test(res.url())) return;
		try {
			const body = await res.json();
			for (const u of body.users || []) {
				const id = String(u.pk ?? u.pk_id ?? u.id);
				fromNetwork.set(id, {
					id,
					username: u.username,
					fullName: u.full_name || ''
				});
			}
			if (!body.next_max_id) reachedEnd = true;
		} catch {
			/* not JSON, ignore */
		}
	});

	await page.goto(`${origin}/${username}/`, { waitUntil: 'domcontentloaded' });

	// The "N followers" link: your XPath first, then the href, then anything saying "followers".
	const link = page
		.locator(`xpath=${FOLLOWERS_LINK_XPATH}`)
		.or(page.locator(`a[href*="/${username}/followers"]`))
		.or(page.getByRole('link', { name: /followers/i }))
		.or(page.getByText(/^[\d.,\s]+[KkMm]?\s*followers$/i))
		.first();

	let expected = null;
	let clicked = false;
	try {
		await link.waitFor({ timeout: 20_000 });
		// Exact follower count (shown in the title attribute when it's abbreviated like "1.2K").
		expected = await link
			.evaluate((a) => {
				const t =
					a.querySelector('[title]')?.getAttribute('title') ||
					a.textContent ||
					'';
				if (/[KkMm]\s*followers/i.test(t) && !a.querySelector('[title]')) return null;
				const n = parseInt(t.replace(/[^\d]/g, ''), 10);
				return Number.isFinite(n) ? n : null;
			})
			.catch(() => null);
		console.log(`Profile shows ${expected ?? '?'} followers. Opening the list...`);
		await link.click();
		clicked = true;
	} catch {
		console.log('Followers link not found, opening the followers URL directly...');
	}

	const listReady = () =>
		page
			.locator(`xpath=${LIST_XPATH}`)
			.or(page.locator('div[role="dialog"]'))
			.first()
			.waitFor({ timeout: 15_000 });
	try {
		if (!clicked) throw 0;
		await listReady();
	} catch {
		await page.goto(`${origin}/${username}/followers/`, {
			waitUntil: 'domcontentloaded'
		});
		try {
			await listReady();
		} catch {
			throw new Error(
				`Couldn't open the followers list on ${origin}/${username}/. ` +
					'Check the profile link, and that this account can see the follower list.'
			);
		}
	}
	await sleep(2000);

	const count = () => fromNetwork.size || fromPage.size;
	let lastCount = -1;
	let idle = 0;

	while (true) {
		// Read whatever is visible right now, then scroll the list container to the bottom.
		const { names, box } = await page.evaluate(
			({ owner, xpath }) => {
				const byXpath = document.evaluate(
					xpath,
					document,
					null,
					XPathResult.FIRST_ORDERED_NODE_TYPE,
					null
				).singleNodeValue;
				const root = byXpath || document.querySelector('div[role="dialog"]');
				if (!root) return { names: [], box: null };

				const names = [];
				for (const a of root.querySelectorAll('a[href]')) {
					const m = /^\/([A-Za-z0-9._]+)\/$/.exec(a.getAttribute('href'));
					if (m && m[1] !== owner && a.textContent.trim()) names.push(m[1]);
				}

				const scrollable = (e) =>
					e &&
					e.scrollHeight > e.clientHeight + 10 &&
					/(auto|scroll)/.test(getComputedStyle(e).overflowY);
				// The XPath element itself, or its nearest scrollable ancestor, or any scrollable child.
				let el = root;
				while (el && el !== document.body && !scrollable(el)) el = el.parentElement;
				if (!scrollable(el)) {
					el = [...root.querySelectorAll('div')]
						.filter(scrollable)
						.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
				}
				if (el) el.scrollTop = el.scrollHeight;
				const last = [...root.querySelectorAll('a[href]')].at(-1);
				if (last) last.scrollIntoView({ block: 'end' });

				const r = (el || root).getBoundingClientRect();
				return { names, box: { x: r.x, y: r.y, w: r.width, h: r.height } };
			},
			{ owner: username, xpath: LIST_XPATH }
		);
		for (const u of names) fromPage.set(u, { username: u });

		// Also send a real mouse wheel over the list, in case Instagram only reacts to that.
		if (box && box.w && box.h) {
			await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
			await page.mouse.wheel(0, 3000);
		}

		await sleep(rand(1500, 3000)); // human-ish pace

		const n = count();
		process.stdout.write(
			`\r  Collected ${n}${expected ? ` / ${expected}` : ''}   `
		);
		if (n === lastCount) idle++;
		else idle = 0;
		lastCount = n;

		if (reachedEnd && idle >= 3) break; // Instagram said "that's everyone"
		if (expected && n >= expected && idle >= 2) break;
		if (idle >= 20) break; // nothing new for a long while
	}
	process.stdout.write('\n');

	// Prefer the network data: it has account ids (so renames are detected) and
	// doesn't include the "Suggested for you" accounts shown under the list.
	const followers = fromNetwork.size
		? [...fromNetwork.values()]
		: [...fromPage.values()];
	followers.sort((a, b) => a.username.localeCompare(b.username));
	return { followers, expected };
}

// ------------------------------------------------------------------ snapshots + diff

function listSnapshots(username) {
	if (!fs.existsSync(SNAP_DIR)) return [];
	return fs
		.readdirSync(SNAP_DIR)
		.filter((f) => f.endsWith('.json'))
		.map((f) => JSON.parse(fs.readFileSync(path.join(SNAP_DIR, f), 'utf8')))
		.filter((s) => s.username === username)
		.sort((a, b) => new Date(a.takenAt) - new Date(b.takenAt));
}

function saveSnapshot(snap) {
	fs.mkdirSync(SNAP_DIR, { recursive: true });
	const base = `${snap.username}_${snap.takenAt.replace(/[:.]/g, '-')}`;
	fs.writeFileSync(
		path.join(SNAP_DIR, `${base}.json`),
		JSON.stringify(snap, null, 2)
	);
	fs.writeFileSync(
		path.join(HERE, `followers_${snap.username}.txt`),
		snap.followers.map((f) => f.username).join('\n') + '\n'
	);
}

function compare(older, newer) {
	const withIds = (s) => s.followers.length && s.followers.every((f) => f.id);
	const byId = withIds(older) && withIds(newer);
	const key = (f) => (byId ? f.id : f.username.toLowerCase());
	const a = new Map(older.followers.map((f) => [key(f), f]));
	const b = new Map(newer.followers.map((f) => [key(f), f]));

	const gone = [...a].filter(([k]) => !b.has(k)).map(([, f]) => f);
	const added = [...b].filter(([k]) => !a.has(k)).map(([, f]) => f);
	const renamed = byId
		? [...b]
				.filter(([k, f]) => a.has(k) && a.get(k).username !== f.username)
				.map(([k, f]) => [a.get(k).username, f.username])
		: [];

	const line = (p, f) =>
		`  ${p} ${f.username}${f.fullName ? `  (${f.fullName})` : ''}  https://www.instagram.com/${f.username}/`;
	const out = [
		`${fmtDate(older.takenAt)} (${older.followers.length})  ->  ${fmtDate(newer.takenAt)} (${newer.followers.length})`
	];
	if (!gone.length && !added.length && !renamed.length)
		out.push('  No changes.');
	if (gone.length)
		out.push(
			`\nUnfollowed you (${gone.length})  [or deactivated / blocked you]:`,
			...gone.map((f) => line('-', f))
		);
	if (added.length)
		out.push(
			`\nNew followers (${added.length}):`,
			...added.map((f) => line('+', f))
		);
	if (renamed.length)
		out.push(
			`\nChanged username (${renamed.length}):`,
			...renamed.map(([x, y]) => `  ~ ${x} -> ${y}`)
		);

	const text = out.join('\n');
	console.log('\n' + text + '\n');
	if (gone.length || added.length || renamed.length)
		fs.appendFileSync(LOG_FILE, `==== ${newer.takenAt}\n${text}\n\n`);
}

// ------------------------------------------------------------------ main

async function main() {
	const args = process.argv.slice(2);
	const headless = args.includes('--headless');
	const urlArg = args.find((a) => !a.startsWith('--'));
	if (!urlArg) {
		console.log(
			'Usage: node crawl.js https://www.instagram.com/your_name/ [--headless]'
		);
		process.exit(1);
	}

	let url;
	try {
		url = new URL(
			/^https?:\/\//.test(urlArg)
				? urlArg
				: `https://www.instagram.com/${urlArg.replace(/^@/, '')}/`
		);
	} catch {
		throw new Error(`That doesn't look like a profile link: ${urlArg}`);
	}
	const username = (
		url.pathname.split('/').filter(Boolean)[0] || ''
	).toLowerCase();
	if (!username) throw new Error(`No username in the link: ${urlArg}`);
	const origin = url.origin;

	const context = await openBrowser(headless);
	try {
		const page = context.pages()[0] || (await context.newPage());
		await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
		await ensureLoggedIn(context, page, origin, headless);

		const { followers, expected } = await crawlFollowers(
			page,
			origin,
			username
		);
		if (!followers.length)
			throw new Error(
				'Collected 0 followers. Instagram may have changed its page; nothing saved.'
			);

		const previous = listSnapshots(username).at(-1);
		const snap = {
			takenAt: new Date().toISOString(),
			username,
			expected,
			followers
		};
		saveSnapshot(snap);
		console.log(
			`Saved ${followers.length} followers -> followers_${username}.txt (+ snapshots/)`
		);
		if (expected && followers.length < expected * 0.98 - 2) {
			console.log(
				`Note: the profile shows ${expected}, but the list only had ${followers.length}. ` +
					'Instagram sometimes hides a few (e.g. restricted or spam accounts). If the gap is big, run again later.'
			);
		}

		if (previous) compare(previous, snap);
		else
			console.log(
				'\nFirst run: this is your baseline. Next time you run it, you will see who unfollowed.\n'
			);
	} finally {
		await context.close();
	}
}

main().catch((err) => {
	console.error(`\nError: ${err.message}\n`);
	process.exit(1);
});
