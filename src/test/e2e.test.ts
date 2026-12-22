import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";

import { decode } from "@msgpack/msgpack";

import { STUDIO_PATH, STUDIO_PROTOCOL, type GroupResult, type GroupView, type SlotView, type Snapshot, type StudioMatch, type TargetOption } from "../common/api";
import { pathKey } from "../common/paths";
import { parsePortSettings, preferredPort } from "../service/ports";

/*
	Drives the real service against a real `rojo serve` and a throwaway git repo,
	with a websocket client standing in for the Studio plugin. Needs git and a
	Rokit-installed rojo 7.7 on PATH.
*/

const API_PORT = 34869;
const api = `http://127.0.0.1:${API_PORT}`;
const root = mkdtempSync(join(tmpdir(), "rojo-hub-e2e-"));
const repo = join(root, "Game");
const featureTree = join(root, "wt-feature");
const home = join(root, "home");
const projectName = `HubE2E-${process.pid}`;
/*
	Test projects get their ports from a range of their own: in the default one a
	test project's hashed port could be one a live Rojo of the user's projects
	holds ("Port N is held by another Rojo"). Every PUT /settings carries it,
	since one without portRange resets it to the default.
*/
const TEST_PORTS = { portRange: "45873-46872" };
const withPorts = (body: unknown) => (body && typeof body === "object" && !("portRange" in body) ? { ...TEST_PORTS, ...body } : body);
let service: ChildProcess;

function gitIn(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });
}

function write(file: string, text: string): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, text);
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	const response = await fetch(api + path, {
		method,
		headers: { "content-type": "application/json", ...(path === "/settings" && existsSyncFile(join(home, "settings-token")) ? { "x-rojo-hub-token": readFileSync(join(home, "settings-token"), "utf8").trim() } : {}) },
		body: body === undefined ? undefined : JSON.stringify(method === "PUT" && path === "/settings" ? withPorts(body) : body),
	});
	const payload = (await response.json()) as T & { error?: string };
	if (!response.ok) throw new Error(`${method} ${path}: ${payload.error}`);
	return payload;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until<T>(what: string, probe: () => Promise<T | undefined | null | false>, ms = 15000): Promise<T> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const value = await probe();
		if (value) return value;
		await sleep(150);
	}
	throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
	mkdirSync(repo, { recursive: true });
	gitIn(repo, "init", "-q", "-b", "main");
	write(join(repo, ".gitignore"), "Packages/\n");
	write(join(repo, "rokit.toml"), '[tools]\nrojo = "rojo-rbx/rojo@7.7.0"\n');
	write(
		join(repo, "default.project.json"),
		JSON.stringify({
			name: projectName,
			servePlaceIds: [123],
			globIgnorePaths: ["**/*.ignored.luau"],
			tree: {
				$className: "DataModel",
				ServerScriptService: { $className: "ServerScriptService", Game: { $path: "src/Server" } },
				ReplicatedStorage: { $className: "ReplicatedStorage", Packages: { $path: "Packages" } },
			},
		}),
	);
	write(join(repo, "src", "Server", "Foo.server.luau"), 'print("main")\n');
	write(join(repo, "src", "Server", "Skip.ignored.luau"), "return 0\n");
	gitIn(repo, "add", "-A");
	gitIn(repo, "commit", "-q", "-m", "main");
	write(join(repo, "Packages", "Dep.luau"), "return 'dep'\n");

	gitIn(repo, "checkout", "-q", "-b", "feature");
	write(join(repo, "src", "Server", "Foo.server.luau"), 'print("feature")\n');
	gitIn(repo, "commit", "-q", "-am", "feature");
	gitIn(repo, "checkout", "-q", "-b", "other", "main");
	write(join(repo, "src", "Server", "Other.server.luau"), 'print("other")\n');
	gitIn(repo, "add", "-A");
	gitIn(repo, "commit", "-q", "-m", "other");
	gitIn(repo, "checkout", "-q", "main");
	gitIn(repo, "worktree", "add", "-q", featureTree, "feature");
	write(join(home, "settings.json"), JSON.stringify(TEST_PORTS));

	service = spawn(process.execPath, [join(__dirname, "..", "service", "main.js")], {
		// A throwaway plugins folder: the service installs its Studio plugin (spec 007), never into the real Studio here.
		env: { ...process.env, ROJO_HUB_HOME: home, ROJO_HUB_PORT: String(API_PORT), ROJO_HUB_STUDIO_PLUGINS: join(root, "Plugins"), ROJO_HUB_VSCODE_USER: join(root, "vscode-user"), ROJO_HUB_VSCODE_EXTENSIONS: join(root, "vscode-extensions") },
		stdio: "inherit",
	});
	await until("service", () => fetch(api + "/health").then((r) => r.ok).catch(() => false));
});

after(async () => {
	await fetch(api + "/shutdown", { method: "POST", body: JSON.stringify({ stopServing: true }) }).catch(() => undefined);
	await sleep(500);
	service?.kill();
});

interface Packet {
	sessionId: string;
	body: { messages: { added: Record<string, { Name: string; Properties: { Source?: { String: string } } }>; removed: string[]; updated: { changedProperties: { Source?: { String: string } } }[] }[] };
}

test("one port, live switches, one session", async () => {
	const slot = await call<SlotView>("POST", "/slots", { path: featureTree });
	assert.equal(pathKey(slot.repoPath), pathKey(repo), "registering from a worktree registers the primary");
	const root = gitIn(repo, "rev-list", "--max-parents=0", "HEAD").trim();
	assert.equal(slot.port, preferredPort(`commit:${root}`, parsePortSettings(TEST_PORTS)), "port hashed from the first commit");
	assert.ok(slot.port >= 45873 && slot.port <= 46872, "in the tests' own range, away from the user's live projects");
	assert.equal(slot.portSource, "hash");
	await assert.rejects(call("POST", "/slots", { path: repo }), /already registered/);

	const started = await call<SlotView>("POST", `/slots/${slot.id}/start`);
	assert.equal(started.state, "running");
	assert.equal(started.mode, "native");

	const info = decode(new Uint8Array(await (await fetch(`http://localhost:${slot.port}/api/rojo`)).arrayBuffer())) as {
		sessionId: string;
		projectName: string;
		rootInstanceId: string;
		expectedPlaceIds: number[];
	};
	assert.equal(info.projectName, projectName);
	assert.deepEqual(info.expectedPlaceIds, [123]);
	const read = decode(new Uint8Array(await (await fetch(`http://localhost:${slot.port}/api/read/${info.rootInstanceId}`)).arrayBuffer())) as {
		messageCursor: number;
		instances: Record<string, { Name: string }>;
	};
	const names = Object.values(read.instances).map((i) => i.Name);
	assert.ok(names.includes("Dep"), "packages served");
	assert.ok(!names.includes("Skip"), "globIgnorePaths honoured natively");

	const packets: Packet[] = [];
	let closed = false;
	const socket = new WebSocket(`ws://localhost:${slot.port}/api/socket/${read.messageCursor}`);
	socket.binaryType = "arraybuffer";
	socket.onmessage = (event) => packets.push(decode(new Uint8Array(event.data as ArrayBuffer)) as Packet);
	socket.onclose = () => (closed = true);
	await new Promise((done) => (socket.onopen = done));
	await until("connection count 1", async () => (await call<SlotView[]>("GET", "/slots"))[0].connections === 1);

	const sources = () => packets.flatMap((p) => p.body.messages.flatMap((m) => [...m.updated.map((u) => u.changedProperties.Source?.String), ...Object.values(m.added).map((a) => a.Properties.Source?.String)])).filter(Boolean);

	const targets = await call<TargetOption[]>("GET", `/slots/${slot.id}/targets`);
	assert.ok(targets.some((t) => t.target.kind === "worktree" && t.branch === "feature"));
	assert.ok(targets.some((t) => t.target.kind === "branch" && t.branch === "other"));
	assert.ok(!targets.some((t) => t.target.kind === "branch" && t.branch === "feature"), "a checked-out branch is offered as its worktree");

	// worktree without Packages: borrowed mode, still one patch on the same session
	let switched = await call<SlotView>("POST", `/slots/${slot.id}/switch`, { target: { kind: "worktree", path: featureTree } });
	assert.equal(switched.mode, "borrowed");
	assert.equal(switched.branch, "feature");
	await until("feature source", async () => sources().some((s) => s!.includes("feature")));

	// edit in the served worktree
	packets.length = 0;
	writeFileSync(join(featureTree, "src", "Server", "Foo.server.luau"), 'print("feature edited")\n');
	await until("edit", async () => sources().some((s) => s!.includes("feature edited")));

	// branch with no worktree: checked out into a view
	packets.length = 0;
	switched = await call<SlotView>("POST", `/slots/${slot.id}/switch`, { target: { kind: "branch", ref: "refs/heads/other" } });
	assert.equal(switched.branch, "other");
	await until("other source", async () => sources().some((s) => s!.includes("other")));
	assert.equal(readdirSync(join(home, "views", slot.id)).length, 1, "one view, named after the commit");

	// back to the primary: views cleaned up
	packets.length = 0;
	switched = await call<SlotView>("POST", `/slots/${slot.id}/switch`, { target: { kind: "worktree", path: repo } });
	assert.equal(switched.mode, "native");
	// "other" branched from main, so the only difference is its extra script going away
	await until("Other removed", async () => packets.some((p) => p.body.messages.some((m) => m.removed.length > 0)));
	assert.equal(readdirSync(join(home, "views", slot.id)).length, 1, "views are kept while rojo runs (rojo-rbx/rojo#1305)");

	// the primary's own project file changes sync live when served natively
	packets.length = 0;
	const project = JSON.parse(readFileSync(join(repo, "default.project.json"), "utf8"));
	project.tree.ServerScriptService.Extra = { $path: "src/Server" };
	writeFileSync(join(repo, "default.project.json"), JSON.stringify(project));
	await until("project edit", async () => packets.some((p) => p.body.messages.some((m) => Object.values(m.added).some((a) => a.Name === "Extra"))));

	for (const packet of packets) assert.equal(packet.sessionId, info.sessionId);
	const after = decode(new Uint8Array(await (await fetch(`http://localhost:${slot.port}/api/rojo`)).arrayBuffer())) as { sessionId: string };
	assert.equal(after.sessionId, info.sessionId, "same session throughout");
	assert.equal(closed, false, "socket never closed");
	assert.equal((await call<SlotView[]>("GET", "/slots"))[0].state, "running");

	socket.close();
	await until("connection count 0", async () => (await call<SlotView[]>("GET", "/slots"))[0].connections === 0);

	// deleting a served subfolder crashes rojo 7.7 (rojo-rbx/rojo#1305); the Hub brings the port back,
	// and a Studio place synced to it is told the project is restarting, so it holds its session (spec 010)
	const answers: StudioMatch[] = [];
	const plugin = new WebSocket(`ws://127.0.0.1:${API_PORT}${STUDIO_PATH}`);
	plugin.onmessage = (event) => {
		const message = JSON.parse(String(event.data)) as StudioMatch | { type: "welcome" | "ping" };
		if (message.type === "welcome") {
			plugin.send(JSON.stringify({ type: "hello", protocol: STUDIO_PROTOCOL, pluginVersion: "e2e", placeId: "424242", gameId: "1", placeName: "E2E", unsaved: false, remembered: projectName }));
		}
		if (message.type === "match") answers.push(message);
	};
	await until("the place's answer", async () => answers.some((answer) => answer.status === "connect" && answer.target?.sessionId === info.sessionId));
	mkdirSync(join(repo, "src", "Server", "Doomed", "Deeper"), { recursive: true });
	writeFileSync(join(repo, "src", "Server", "Doomed", "Deeper", "X.luau"), "return 1\n");
	await sleep(800);
	rmSync(join(repo, "src", "Server", "Doomed"), { recursive: true, force: true });
	const restarted = await until("restart after crash", async () => {
		const [view] = await call<SlotView[]>("GET", "/slots");
		return view.state === "running" && view.sessionId !== info.sessionId && view;
	}, 30000);
	assert.match(restarted.warnings.join("\n"), /crashed .* restarted/);
	assert.ok(answers.some((answer) => answer.status === "stopped" && answer.restarting === true), "the place heard the project was restarting");
	await until("the place's new answer", async () => answers.at(-1)?.status === "connect" && answers.at(-1)?.target?.sessionId === restarted.sessionId);
	plugin.close();
	assert.equal(readdirSync(join(home, "views", slot.id)).length, 0, "restart collected the unused view");

	// a servePort in the project file wins; the running slot moves to it
	const movedTo = slot.port === 35500 ? 35501 : 35500;
	const withPort = JSON.parse(readFileSync(join(repo, "default.project.json"), "utf8"));
	withPort.servePort = movedTo;
	writeFileSync(join(repo, "default.project.json"), JSON.stringify(withPort));
	const moved = await until("move to servePort", async () => {
		const [view] = await call<SlotView[]>("GET", "/slots");
		return view.port === movedTo && view.state === "running" && view;
	}, 30000);
	assert.equal(moved.portSource, "servePort");
	assert.match(moved.warnings.join("\n"), new RegExp(`Port moved from ${slot.port} to ${movedTo}`));
	const answer = decode(new Uint8Array(await (await fetch(`http://localhost:${movedTo}/api/rojo`)).arrayBuffer())) as { projectName: string };
	assert.equal(answer.projectName, projectName);

	const stopped = await call<SlotView>("POST", `/slots/${slot.id}/stop`);
	assert.equal(stopped.state, "stopped");
	await call("DELETE", `/slots/${slot.id}`);
	assert.deepEqual(await call("GET", "/slots"), []);
});

async function makeRepo(name: string): Promise<string> {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	gitIn(dir, "init", "-q", "-b", "main");
	write(join(dir, "rokit.toml"), '[tools]\nrojo = "rojo-rbx/rojo@7.7.0"\n');
	write(
		join(dir, "default.project.json"),
		JSON.stringify({ name: `${name}-${process.pid}`, tree: { $className: "DataModel", ServerScriptService: { $className: "ServerScriptService", Code: { $path: "src" } } } }),
	);
	write(join(dir, "src", "Main.server.luau"), `print("${name}")\n`);
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-q", "-m", name);
	return dir;
}

test("groups nest without loops, serve only, and stop without taking shared projects down", async () => {
	const [one, two] = await Promise.all([makeRepo("GroupOne"), makeRepo("GroupTwo")]);
	const a = await call<SlotView>("POST", "/slots", { path: one });
	const b = await call<SlotView>("POST", "/slots", { path: two });
	// reordering is display only: it is saved, and never moves a port
	const portsBefore = (await call<SlotView[]>("GET", "/slots")).map((slot) => [slot.id, slot.port]);
	await call("PUT", "/order", { projects: [b.id, a.id], groups: [] });
	assert.deepEqual((await call<{ projects: string[] }>("GET", "/order")).projects, [b.id, a.id]);
	await sleep(3500); // the service recomputes ports every 3 s
	assert.deepEqual((await call<SlotView[]>("GET", "/slots")).map((slot) => [slot.id, slot.port]), portsBefore);

	const state = async (id: string) => (await call<SlotView[]>("GET", "/slots")).find((slot) => slot.id === id)!.state;

	const both = await call<GroupView>("POST", "/groups", { name: "Both", slotIds: [a.id, b.id] });
	const onlyA = await call<GroupView>("POST", "/groups", { name: "Just One", slotIds: [a.id] });
	await assert.rejects(call("POST", "/groups", { name: "both", slotIds: [] }), /already a group/);
	await assert.rejects(call("POST", "/groups", { name: "Ghost", slotIds: ["nope"] }), /No project/);

	let result = await call<GroupResult>("POST", `/groups/${both.id}/start`, {});
	assert.deepEqual(result.failed, []);
	assert.deepEqual(result.started.sort(), [a.id, b.id].sort());
	assert.equal(await state(a.id), "running");
	assert.equal(await state(b.id), "running");
	const sessionA = (await call<SlotView[]>("GET", "/slots")).find((slot) => slot.id === a.id)!.sessionId;

	result = await call<GroupResult>("POST", `/groups/${onlyA.id}/start`, { only: true });
	assert.deepEqual(result.stopped, [b.id], "serve-only stops projects outside the group");
	assert.deepEqual(result.started, [], "members already serving are left alone");
	assert.equal(await state(b.id), "stopped");
	assert.equal((await call<SlotView[]>("GET", "/slots")).find((slot) => slot.id === a.id)!.sessionId, sessionA, "same session kept");

	// Just One is running (Singleton), so stopping Both must keep A: another running group uses it
	result = await call<GroupResult>("POST", `/groups/${both.id}/stop`);
	assert.deepEqual(result.kept, [{ id: a.id, because: "Just One" }]);
	assert.equal(await state(a.id), "running");
	result = await call<GroupResult>("POST", `/groups/${onlyA.id}/stop`);
	assert.deepEqual(result.stopped, [a.id]);
	assert.equal(await state(a.id), "stopped");

	// nesting: Outer holds Both; Both can't then hold Outer, nor itself
	const outer = await call<GroupView>("POST", "/groups", { name: "Outer", groupIds: [both.id] });
	assert.deepEqual(outer.projectIds.sort(), [a.id, b.id].sort(), "nested projects count");
	await assert.rejects(call("PUT", `/groups/${both.id}`, { groupIds: [outer.id] }), /would loop.*Outer → Both|Outer → Both.*would loop/);
	await assert.rejects(call("PUT", `/groups/${both.id}`, { groupIds: [both.id] }), /can't contain itself/);
	result = await call<GroupResult>("POST", `/groups/${outer.id}/start`, {});
	assert.deepEqual(result.started.sort(), [a.id, b.id].sort(), "starting Outer starts the nested group's projects");
	assert.equal((await call<GroupView[]>("GET", "/groups")).find((group) => group.id === outer.id)!.active, true);
	result = await call<GroupResult>("POST", `/groups/${outer.id}/stop`);
	assert.deepEqual(result.stopped.sort(), [a.id, b.id].sort());
	await call("DELETE", `/groups/${both.id}`);
	assert.deepEqual((await call<GroupView[]>("GET", "/groups")).find((group) => group.id === outer.id)!.groupIds, [], "deleted group leaves the groups holding it");
	await call("DELETE", `/groups/${outer.id}`);
	const again = await call<GroupView>("POST", "/groups", { name: "Both", slotIds: [a.id, b.id] });

	// Stop all stops every serving project and marks every group stopped
	await call<GroupResult>("POST", `/groups/${again.id}/start`, {});
	assert.equal(await state(a.id), "running");
	const all = await call<{ stopped: string[]; failed: unknown[] }>("POST", "/stop-all");
	assert.deepEqual(all.stopped.sort(), [a.id, b.id].sort());
	assert.deepEqual(all.failed, []);
	assert.equal(await state(b.id), "stopped");
	assert.equal((await call<GroupView[]>("GET", "/groups")).every((group) => !group.active), true, "no group left running");

	await call("PUT", `/groups/${again.id}`, { name: "Renamed" });
	await call("DELETE", `/slots/${b.id}`);
	const groups = await call<GroupView[]>("GET", "/groups");
	assert.deepEqual(groups.find((group) => group.id === again.id)!.slotIds, [a.id], "removed project leaves its groups");
	assert.equal(groups.find((group) => group.id === again.id)!.name, "Renamed");
	await call("DELETE", `/groups/${again.id}`);
	await call("DELETE", `/groups/${onlyA.id}`);
	await call("DELETE", `/slots/${a.id}`);
	assert.deepEqual(await call("GET", "/groups"), []);
});

test("branch picker: cached list kept fresh, fetch, new branch, build, and a checkout in a served worktree", async () => {
	const origin = await makeRepo("BranchyOrigin");
	const dir = join(root, "Branchy");
	gitIn(root, "clone", "-q", origin, dir);
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	const labels = async () => (await call<TargetOption[]>("GET", `/slots/${slot.id}/targets`)).map((option) => option.label);
	assert.ok((await labels()).includes(basename(dir)), "the primary checkout is listed");

	// the list is served from memory, and a branch made outside the Hub shows up by itself
	const stamp = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!.targetsAt;
	const before = await stamp();
	assert.ok(before > 0, "the list was read in the background after registering");
	let started = Date.now();
	await labels();
	assert.ok(Date.now() - started < 200, `a cached list comes back at once (${Date.now() - started} ms)`);
	gitIn(dir, "branch", "made-outside");
	await until("the new branch in the picker", async () => (await labels()).includes("made-outside"), 5000);
	assert.ok((await stamp()) > before, "targetsAt moves when a newer list is read");

	// Fetch picks up a branch pushed to the remote since
	gitIn(origin, "branch", "pushed-since");
	assert.ok(!(await labels()).includes("origin/pushed-since"));
	const fetched = await call<TargetOption[]>("POST", `/slots/${slot.id}/fetch`);
	assert.ok(fetched.some((option) => option.label === "origin/pushed-since"), "fetch lists the new remote branch");

	// New branch: git's rules and existing names are refused; a good one gets a worktree beside the repo and is served
	await assert.rejects(call("POST", `/slots/${slot.id}/branch`, { name: "bad name", base: "main" }), /not a valid branch name/);
	await assert.rejects(call("POST", `/slots/${slot.id}/branch`, { name: "made-outside", base: "main" }), /already exists/);
	await assert.rejects(call("POST", `/slots/${slot.id}/branch`, { name: "fine", base: "no-such-base" }), /is not a branch or commit/);
	const made = await call<{ slot: SlotView; path: string; branch: string; via: string }>("POST", `/slots/${slot.id}/branch`, { name: "feat/new-thing", base: "main" });
	assert.equal(made.via, "git", "a repo Orca does not know gets a git worktree");
	assert.equal(pathKey(made.path), pathKey(join(root, "Branchy-worktrees", "feat-new-thing")));
	assert.equal(made.branch, "feat/new-thing");
	assert.deepEqual(made.slot.target, { kind: "worktree", path: made.path });
	assert.equal(gitIn(made.path, "branch", "--show-current").trim(), "feat/new-thing");

	// Build a place file of what the slot serves, while stopped
	const output = join(root, "out", "Branchy.rbxl");
	const built = await call<{ output: string; bytes: number }>("POST", `/slots/${slot.id}/build`, { output });
	assert.ok(built.bytes > 0 && readFileSync(output).length === built.bytes, "the place file was written");

	// A checkout made in the served worktree is noticed and explained
	await call<SlotView>("POST", `/slots/${slot.id}/start`);
	gitIn(made.path, "checkout", "-q", "-b", "swapped-in");
	const noticed = await until("the checkout note", async () => {
		const view = (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!;
		return view.warnings.some((warning) => /swapped-in was checked out in feat-new-thing/.test(warning)) && view;
	});
	assert.equal(noticed.state, "running", "a checkout that removes no folder leaves Rojo running");
	await until("the label to follow the checkout", async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!.targetLabel === "swapped-in");

	// Sourcemaps (spec 003): never created where git would show it; written on request; then kept up to date, through a crash
	const view = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!;
	const sourcemap = join(made.path, "sourcemap.json");
	assert.equal((await view()).sourcemap.state, "off");
	assert.match((await view()).sourcemap.detail, /not gitignored/);
	assert.throws(() => readFileSync(sourcemap), "nothing was written");
	await call("POST", `/slots/${slot.id}/sourcemap`);
	assert.ok(readFileSync(sourcemap, "utf8").includes("Main.server.luau"), "Update sourcemap.json writes it once");
	await call("PUT", "/settings", { sourcemaps: true });
	await until("the watcher", async () => (await view()).sourcemap.state === "watching");
	write(join(made.path, "src", "Later.server.luau"), "print(1)\n");
	await until("a new file in the sourcemap", async () => readFileSync(sourcemap, "utf8").includes("Later.server.luau"));
	write(join(made.path, "src", "Gone", "X.luau"), "return 1\n");
	await until("the folder in the sourcemap", async () => readFileSync(sourcemap, "utf8").includes("X.luau"));
	rmSync(join(made.path, "src", "Gone"), { recursive: true, force: true }); // rojo-rbx/rojo#1305 kills the watcher
	await sleep(2500);
	write(join(made.path, "src", "AfterCrash.server.luau"), "print(2)\n");
	await until("the restarted watcher to see a new file", async () => readFileSync(sourcemap, "utf8").includes("AfterCrash.server.luau"));
	await call("PUT", "/settings", { sourcemaps: false });
	await until("the watcher to stop", async () => (await view()).sourcemap.state === "off");

	await call("DELETE", `/slots/${slot.id}`);
});

/** Calls one of the service's MCP tools (spec 004) the way an agent does. */
async function tool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
	const response = await fetch(api + "/mcp", {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	const payload = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } };
	return { text: payload.result.content[0].text, isError: payload.result.isError === true };
}

/** Like tool, as a client of protocol 2025-06-18: also the structuredContent (spec 011). */
async function structured(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
	const response = await fetch(api + "/mcp", {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	const payload = (await response.json()) as { result: { structuredContent?: Record<string, any> } };
	assert.ok(payload.result.structuredContent, `${name} gave structuredContent`);
	return payload.result.structuredContent;
}

test("agents over MCP: serve_here switches live and claims, other worktrees wait, a user switch clears the claim", async () => {
	const dir = await makeRepo("Agenty");
	const alpha = join(root, "Agenty-alpha");
	const beta = join(root, "Agenty-beta");
	gitIn(dir, "worktree", "add", "-q", "-b", "alpha", alpha);
	gitIn(dir, "worktree", "add", "-q", "-b", "beta", beta);
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	const view = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!;

	const stranger = await makeRepo("Stranger");
	assert.match((await tool("serve_here", { path: stranger })).text, /does not serve/, "an unregistered repo is explained");
	assert.match((await tool("serve_here", { path: "relative/path" })).text, /must be absolute/);

	const { sessionId } = await call<SlotView>("POST", `/slots/${slot.id}/start`);
	const first = await tool("serve_here", { path: join(alpha, "src") });
	assert.ok(!first.isError, first.text);
	assert.match(first.text, /now serves .*Agenty-alpha.*Rojo is serving/s);
	let now = await view();
	assert.equal(now.target.kind === "worktree" && pathKey(now.target.path), pathKey(alpha), "any folder inside the worktree serves its root");
	assert.equal(now.sessionId, sessionId, "switched live, not restarted");
	assert.equal(now.claim?.label, "Agenty-alpha");

	const refused = await tool("serve_here", { path: beta });
	assert.ok(refused.isError);
	assert.match(refused.text, /claimed by an agent working in Agenty-alpha/);
	assert.match((await tool("status", { path: beta })).text, /NOT being served/);
	assert.match((await tool("status", { path: alpha })).text, /your worktree is the one being served/);

	// structured status of a served worktree (spec 011): path, branch, commit, claim
	const data = await structured("status", { path: alpha });
	const state = (data.projects as Record<string, any>[]).find((entry) => entry.id === slot.id)!;
	assert.equal(state.served.kind, "worktree");
	assert.equal(pathKey(state.served.path), pathKey(alpha));
	assert.equal(state.served.branch, "alpha");
	assert.equal(state.served.commit, gitIn(alpha, "rev-parse", "HEAD").trim(), "the served worktree's HEAD");
	assert.equal(state.claim.holder, "Agenty-alpha");
	assert.equal(state.claim.yours, true);
	assert.ok(state.claim.secondsLeft > 0 && Date.parse(state.claim.until) > Date.now());
	assert.equal(state.rojo.state, "running");
	assert.equal(state.yourWorktreeServed, true);
	assert.equal(data.yourProject, slot.id);
	assert.equal((await structured("status", { path: beta })).projects.find((entry: Record<string, any>) => entry.id === slot.id).claim.yours, false);

	const forced = await tool("serve_here", { path: beta, force: true });
	assert.ok(!forced.isError, forced.text);
	assert.equal((await view()).claim?.label, "Agenty-beta");
	assert.ok((await tool("release", { path: alpha })).isError, "only the holder releases");
	assert.match((await tool("release", { path: beta })).text, /Released/);
	assert.equal((await view()).claim, null);

	const switched = await tool("switch", { project: slot.projectName, target: "alpha" });
	assert.ok(!switched.isError, switched.text);
	now = await view();
	assert.equal(now.target.kind === "worktree" && pathKey(now.target.path), pathKey(alpha), "a branch checked out in a worktree is served from it");
	assert.ok(now.claim);

	await call<SlotView>("POST", `/slots/${slot.id}/switch`, { target: { kind: "worktree", path: dir } });
	assert.equal((await view()).claim, null, "a switch by the user clears the claim");
	assert.equal((await view()).sessionId, sessionId);
	assert.ok((await tool("build", { project: slot.projectName, output: "out.rbxl" })).isError, "a relative output is refused");

	await call("DELETE", `/slots/${slot.id}`);
});

test("rojoHub.claimMinutes 0: a claim never runs out, and the panel's release route ends it (with then_return)", async () => {
	const dir = await makeRepo("Foreverly");
	const alpha = join(root, "Foreverly-alpha");
	gitIn(dir, "worktree", "add", "-q", "-b", "forever-alpha", alpha);
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	const view = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!;
	await call("POST", `/slots/${slot.id}/start`);
	await call("PUT", "/settings", { claimMinutes: 0 });
	try {
		const first = await tool("serve_here", { path: alpha, then_return: true });
		assert.ok(!first.isError, first.text);
		assert.match(first.text, /You hold it until you call release \(claims don't run out: rojoHub\.claimMinutes is 0\)/);
		assert.equal((await view()).claim?.until, Number.MAX_SAFE_INTEGER, "the card's claim never runs out");
		const state = (await structured("status", { path: alpha })).projects.find((entry: Record<string, any>) => entry.id === slot.id);
		assert.equal(state.claim.until, null);
		assert.equal(state.claim.secondsLeft, null);
		assert.match((await tool("status", { path: alpha })).text, /claimed by an agent in Foreverly-alpha until it calls release/);

		// the user releases it from the panel: the same release as the tool's, so then_return hands back
		const released = await call<{ released: boolean; returned: boolean }>("POST", `/slots/${slot.id}/release`);
		assert.deepEqual(released, { released: true, returned: true });
		const after = await view();
		assert.equal(after.claim, null);
		assert.equal(after.target.kind === "worktree" && pathKey(after.target.path), pathKey(dir), "it went back to what it served before");
		assert.deepEqual(await call("POST", `/slots/${slot.id}/release`), { released: false, returned: false }, "nothing left to release");

		// an N-minute setting claims with a clock time again
		await call("PUT", "/settings", { claimMinutes: 20 });
		assert.ok(!(await tool("serve_here", { path: alpha })).isError);
		assert.ok((await view()).claim!.until < Date.now() + 21 * 60_000);
		assert.deepEqual(await call("POST", `/slots/${slot.id}/release`), { released: true, returned: false });
	} finally {
		await call("PUT", "/settings", { claimMinutes: 15 });
	}
	await call("DELETE", `/slots/${slot.id}`);
});

test("ensure over MCP (spec 011): starts a stopped project and serves the worktree, then does nothing twice; with no Studio it says so at once", async () => {
	const dir = await makeRepo("Ensurey");
	const alpha = join(root, "Ensurey-alpha");
	gitIn(dir, "worktree", "add", "-q", "-b", "ensure-alpha", alpha);
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	const view = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!;
	assert.equal((await view()).state, "stopped");

	const first = await structured("ensure", { path: alpha });
	assert.deepEqual(first.steps.slice(0, 2).map((step: Record<string, string>) => `${step.step}:${step.outcome}`), ["start:done", "serve:done"]);
	assert.equal(first.ready, false);
	assert.equal(first.failure.reason, "no_listed_places", "the project file names no places and no Studio is open");
	assert.equal(first.project.rojo.state, "running");
	assert.equal(first.project.yourWorktreeServed, true);
	assert.deepEqual(first.placeIds, []);
	const now = await view();
	assert.equal(now.state, "running");
	assert.equal(now.target.kind === "worktree" && pathKey(now.target.path), pathKey(alpha));
	assert.equal(now.claim?.label, "Ensurey-alpha");
	const { sessionId } = now;

	const second = await structured("ensure", { path: join(alpha, "src") });
	assert.deepEqual(second.steps.slice(0, 2).map((step: Record<string, string>) => `${step.step}:${step.outcome}`), ["start:already", "serve:already"]);
	assert.equal(second.failure.reason, "no_listed_places");
	assert.equal((await view()).sessionId, sessionId, "no restart");
	assert.ok((await tool("ensure", { path: alpha })).isError, "a failure is an error result");
	assert.equal((await structured("ensure", { path: dir, project: "nothing-like-this" })).failure.reason, "no_project");
	const badPlace = await structured("ensure", { path: alpha, place: "abc" });
	assert.equal(badPlace.failure.reason, "no_listed_places");
	assert.match(badPlace.failure.message, /positive integer/);

	await call("DELETE", `/slots/${slot.id}`);
});

test("agents control Rojo-Hub over MCP (spec 008): add, start, log, groups, branches, guarded stops, waiting for a claim", async () => {
	const dir = await makeRepo("Controlly");
	const other = join(root, "Controlly-other");
	gitIn(dir, "worktree", "add", "-q", "-b", "other", other);
	const ok = async (name: string, args: Record<string, unknown>) => {
		const answer = await tool(name, args);
		assert.ok(!answer.isError, `${name}: ${answer.text}`);
		return answer.text;
	};
	const view = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => pathKey(entry.repoPath) === pathKey(dir))!;

	// an agent in an unregistered repo adds it, then starts it
	assert.match(await ok("add_project", { path: join(dir, "src") }), /Added .* It is stopped/);
	const name = (await view()).projectName;
	assert.match(await ok("start", { path: dir }), /Started .*Rojo is serving/);
	assert.match(await ok("start", { path: dir }), /already serving/, "starting a serving project is harmless");
	assert.match(await ok("log", { path: dir, lines: 5 }), /Rojo log/);
	assert.match(await ok("project_files", { path: dir }), /serves default\.project\.json/);
	assert.match((await tool("set_project_file", { path: dir, file: "default.project.json" })).text, /stop it first/, "a project file changes only while stopped");
	assert.match(await ok("branches", { path: dir }), /\* main[\s\S]*other: worktree/);

	// stopping is guarded by another worktree's claim
	await ok("serve_here", { path: other });
	const guarded = await tool("stop", { path: dir });
	assert.ok(guarded.isError);
	assert.match(guarded.text, /claimed by an agent working in Controlly-other/);

	// waiting: a second worktree asks with wait and gets the project as soon as the first releases it
	const waiting = tool("serve_here", { path: dir, wait: 20 });
	await new Promise((done) => setTimeout(done, 1200));
	await ok("release", { path: other });
	const waited = await waiting;
	assert.ok(!waited.isError, waited.text);
	assert.equal((await view()).claim?.label, basename(dir), "the waiter took it when it was released");
	await ok("release", { path: dir });

	// the holder of a claim may stop its own project; stop_all always needs force
	assert.ok((await tool("stop_all", {})).isError, "stop_all without force is refused");
	await ok("serve_here", { path: dir });
	assert.match(await ok("stop", { path: dir }), /Stopped/, "the claim's holder may stop it");
	await ok("release", { path: dir });

	// groups
	assert.match(await ok("create_group", { name: `Control-${process.pid}`, projects: [name] }), /Made group/);
	assert.match(await ok("start_group", { group: `Control-${process.pid}` }), new RegExp(`Started: ${name}`));
	assert.match(await ok("status", {}), new RegExp(`Control-${process.pid} \\(id [^)]+\\), running: ${name}`));
	assert.match(await ok("edit_group", { group: `Control-${process.pid}`, name: `Renamed-${process.pid}` }), /Renamed-/);
	assert.match(await ok("stop_group", { group: `Renamed-${process.pid}` }), new RegExp(`Stopped: ${name}`));
	assert.match(await ok("delete_group", { group: `Renamed-${process.pid}` }), /Deleted group/);

	// a new branch in a worktree of its own, served and claimed for it
	const made = await ok("new_branch", { path: dir, name: "agent-work" });
	assert.match(made, /Made branch agent-work .* Work in /);
	const now = await view();
	assert.equal(now.branch, "agent-work");
	assert.match(now.claim?.label ?? "", /agent-work/);
	await tool("release", { project: name, force: true });

	// a base is fetched first: behind its remote it starts from the remote's commit, diverged or ahead it stays local
	assert.match(made, /could not fetch, used local main/, "no remote: carries on and says so");
	const bare = join(root, "origin.git");
	gitIn(root, "init", "-q", "--bare", "-b", "main", bare);
	gitIn(dir, "remote", "add", "origin", bare);
	gitIn(dir, "push", "-q", "-u", "origin", "main");
	const clone = join(root, "origin-clone");
	gitIn(root, "clone", "-q", bare, clone);
	write(join(clone, "src", "Remote.server.luau"), 'print("remote")\n');
	gitIn(clone, "add", "-A");
	gitIn(clone, "commit", "-q", "-m", "remote ahead");
	gitIn(clone, "push", "-q", "origin", "main");
	const remoteTip = gitIn(clone, "rev-parse", "HEAD").trim();
	const behind = await ok("new_branch", { path: dir, name: "from-remote", base: "main" });
	assert.match(behind, /Made branch from-remote from origin\/main/);
	assert.equal(gitIn(dir, "rev-parse", "from-remote").trim(), remoteTip, "started from the remote commit");
	assert.throws(() => gitIn(dir, "config", "--get", "branch.from-remote.merge"), "a branch started from a remote ref does not track it (the key is unset)");
	await tool("release", { project: name, force: true });
	// local main now diverges from the remote's
	write(join(dir, "src", "Local.server.luau"), 'print("local")\n');
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-q", "-m", "local only");
	const localTip = gitIn(dir, "rev-parse", "main").trim();
	const diverged = await ok("new_branch", { path: dir, name: "from-diverged", base: "main" });
	assert.match(diverged, /Made branch from-diverged from main \(.*diverged/);
	assert.equal(gitIn(dir, "rev-parse", "from-diverged").trim(), localTip);
	await tool("release", { project: name, force: true });
	// merged in, local main is ahead of the remote and is used as it is
	gitIn(dir, "merge", "-q", "--no-edit", "origin/main");
	const aheadTip = gitIn(dir, "rev-parse", "main").trim();
	const ahead = await ok("new_branch", { path: dir, name: "from-ahead", base: "main" });
	assert.match(ahead, /Made branch from-ahead from main in /);
	assert.equal(gitIn(dir, "rev-parse", "from-ahead").trim(), aheadTip);
	await tool("release", { project: name, force: true });

	assert.match(await ok("remove_project", { path: dir }), /Removed .* files are untouched/);
	assert.equal(await view(), undefined);
});

test("setup commands (spec 012): new_branch installs before the first switch, a failure keeps the worktree, ensure sets up an unserved worktree and skips a served one", async () => {
	const dir = await makeRepo("Setupy");
	write(join(dir, "wally.toml"), '[package]\nname = "a/b"\nversion = "0.1.0"\nregistry = "https://github.com/UpliftGames/wally-index"\nrealm = "shared"\n[dependencies]\nRoact = "a/roact@1.0.0"\n');
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-q", "-m", "wally");
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	const view = async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!;
	const scripts = join(root, "setupy-scripts");
	// Records where the project pointed while it ran, and installs a Packages folder like wally would.
	write(
		join(scripts, "install.cjs"),
		`const fs=require("fs");
fetch(${JSON.stringify(api + "/slots")}).then((r)=>r.json()).then((slots)=>{
	const slot=slots.find((entry)=>entry.id===${JSON.stringify(slot.id)});
	fs.mkdirSync("Packages",{recursive:true});
	fs.writeFileSync("Packages/marker.txt",JSON.stringify({served:slot.target.path,branch:process.env.ROJO_HUB_BRANCH}));
});`,
	);
	write(join(scripts, "fail.cjs"), `console.error("wally: registry unreachable");process.exit(5);`);
	const configure = (commands: unknown[]) => call("PUT", "/settings", { setupCommands: { [dir]: commands } });
	const node = (script: string) => ({ command: process.execPath, args: [join(scripts, script)] });
	try {
		await call("POST", `/slots/${slot.id}/start`);
		const before = await view();
		await configure([node("install.cjs")]);

		// new_branch: the install ran in the new worktree while the project still served the old target
		const made = await tool("new_branch", { path: dir, name: "setup-ok" });
		assert.ok(!made.isError, made.text);
		assert.match(made.text, /setup 1 of 1: .*install\.cjs.* ok/);
		const path = / in ([A-Za-z]:\\.+?) \(a git worktree\)/.exec(made.text)![1];
		const marker = JSON.parse(readFileSync(join(path, "Packages", "marker.txt"), "utf8"));
		assert.equal(pathKey(marker.served), pathKey(dir), "setup ran before the project was switched to the new worktree");
		assert.equal(marker.branch, "setup-ok");
		const after = await view();
		assert.equal(after.target.kind === "worktree" && pathKey(after.target.path), pathKey(path), "then it was switched");
		assert.equal(after.sessionId, before.sessionId, "without restarting rojo");
		await tool("release", { project: slot.projectName, force: true });

		// a failing command: the worktree and branch stay, nothing is switched, nobody holds the project
		await configure([node("install.cjs"), node("fail.cjs")]);
		const failed = await tool("new_branch", { path: dir, name: "setup-bad" });
		assert.ok(failed.isError);
		assert.match(failed.text, /Setup failed at ".*fail\.cjs.*" \(step 2 of 2\): exited with code 5/);
		assert.match(failed.text, /wally: registry unreachable/);
		const kept = /The worktree (.+?) was kept/.exec(failed.text)![1];
		assert.equal(readFileSync(join(kept, "Packages", "marker.txt"), "utf8").length > 0, true, "the first command's work is not undone");
		assert.match(gitIn(dir, "branch", "--list", "setup-bad"), /setup-bad/);
		const unchanged = await view();
		assert.equal(unchanged.target.kind === "worktree" && pathKey(unchanged.target.path), pathKey(path), "not switched");
		assert.equal(unchanged.claim, null);
		const audit = readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.ok(audit.some((entry) => entry.action === "setup" && entry.exitCode === 5 && /registry unreachable/.test(entry.outputTail)), "the failure is in the audit log");

		// ensure: an unserved worktree without Packages is set up, then served; a served one is only warned about
		await configure([node("install.cjs")]);
		const served = join(root, "Setupy-served");
		const fresh = join(root, "Setupy-fresh");
		gitIn(dir, "worktree", "add", "-q", "-b", "setup-served", served);
		gitIn(dir, "worktree", "add", "-q", "-b", "setup-fresh", fresh);
		await tool("serve_here", { path: served, force: true });
		const skipped = await structured("ensure", { path: served, force: true });
		const stepsOf = (data: Record<string, any>) => data.steps.map((step: Record<string, string>) => `${step.step}:${step.outcome}`);
		assert.deepEqual(stepsOf(skipped).slice(0, 3), ["start:already", "setup:skipped", "serve:already"]);
		assert.match(skipped.steps[1].detail, /being served/);
		assert.ok(skipped.warnings.some((line: string) => line.startsWith("packages:")), "the missing Packages are a warning");
		assert.equal(existsSyncFile(join(served, "Packages", "marker.txt")), false, "nothing was installed in a served worktree");
		const ran = await structured("ensure", { path: fresh, force: true });
		assert.deepEqual(stepsOf(ran).slice(0, 3), ["start:already", "setup:done", "serve:done"]);
		assert.equal(JSON.parse(readFileSync(join(fresh, "Packages", "marker.txt"), "utf8")).served !== undefined, true);
		assert.ok(!ran.warnings.some((line: string) => line.startsWith("packages:")), "checked again after setup");
		const again = await structured("ensure", { path: fresh, force: true });
		assert.ok(!stepsOf(again).includes("setup:done"), "a second ensure runs nothing");
		assert.equal((await view()).sessionId, before.sessionId, "rojo was never restarted");
	} finally {
		await call("PUT", "/settings", { setupCommands: {} });
		await call("DELETE", `/slots/${slot.id}`);
	}
});
function existsSyncFile(file: string): boolean {
	try {
		readFileSync(file);
		return true;
	} catch {
		return false;
	}
}

test("settings token: yolo and setupCommands are applied only with the hub home's settings-token; other fields and omitted ones are kept", async () => {
	const token = readFileSync(join(home, "settings-token"), "utf8").trim();
	assert.match(token, /^[0-9a-f]{64}$/, "the service made the token on start");
	const put = async (headers: Record<string, string>, body: unknown) =>
		(await fetch(api + "/settings", { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(withPorts(body)) }).then((response) => response.json())) as { ok: boolean; ignored?: string[] };
	const saved = () => JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
	try {
		const none = await put({}, { yolo: true, setupCommands: { x: [] }, sourcemaps: true });
		assert.deepEqual(none.ignored, ["yolo", "setupCommands"]);
		assert.equal(saved().yolo, false);
		assert.deepEqual(saved().setupCommands, {});
		const wrong = await put({ "x-rojo-hub-token": "0".repeat(64) }, { yolo: true });
		assert.deepEqual(wrong.ignored, ["yolo"]);
		assert.equal(saved().yolo, false);
		const good = await put({ "x-rojo-hub-token": token }, { yolo: true, setupCommands: { x: [] } });
		assert.equal(good.ignored, undefined);
		assert.equal(saved().yolo, true);
		assert.deepEqual(saved().setupCommands, { x: [] });
		await put({}, { sourcemaps: true });
		assert.equal(saved().yolo, true, "a push without the token or the fields keeps what was saved");
		await put({ "x-rojo-hub-token": token }, { sourcemaps: true });
		assert.equal(saved().yolo, true, "a push that omits yolo keeps it");
		assert.deepEqual(saved().setupCommands, { x: [] }, "and setupCommands");
	} finally {
		await put({ "x-rojo-hub-token": token }, { yolo: false, setupCommands: {} });
	}
});

test("project files: added by default or the only one, changed live with a restart, refused on a clash", async () => {
	const tree = (label: string) => ({ $className: "DataModel", ServerScriptService: { $className: "ServerScriptService", Code: { $path: label } } });
	const lib = await makeRepo("Libby");
	write(join(lib, "tests", "Spec.server.luau"), 'print("spec")\n');
	write(join(lib, "test.project.json"), JSON.stringify({ name: `LibbyTests-${process.pid}`, tree: tree("tests") }));
	write(join(lib, "clash.project.json"), JSON.stringify({ name: `Solo-${process.pid}`, tree: tree("tests") }));

	const only = join(root, "Solo");
	mkdirSync(only, { recursive: true });
	gitIn(only, "init", "-q", "-b", "main");
	write(join(only, "rokit.toml"), '[tools]\nrojo = "rojo-rbx/rojo@7.7.0"\n');
	write(join(only, "src", "Main.server.luau"), 'print("solo")\n');
	write(join(only, "test.project.json"), JSON.stringify({ name: `Solo-${process.pid}`, tree: tree("src") }));
	gitIn(only, "add", "-A");
	gitIn(only, "commit", "-q", "-m", "solo");

	const many = join(root, "Many");
	mkdirSync(many, { recursive: true });
	gitIn(many, "init", "-q", "-b", "main");
	write(join(many, "a.project.json"), JSON.stringify({ name: "A", tree: tree("src") }));
	write(join(many, "b.project.json"), JSON.stringify({ name: "B", tree: tree("src") }));
	await assert.rejects(call("POST", "/slots", { path: many }), /several project files/);
	await assert.rejects(call("POST", "/slots", { path: many, projectFile: "../a.project.json" }), /file name/);

	const solo = await call<SlotView>("POST", "/slots", { path: only });
	assert.equal(solo.projectFile, "test.project.json", "a folder's only project file is used");

	const slot = await call<SlotView>("POST", "/slots", { path: lib });
	assert.equal(slot.projectFile, "default.project.json", "default.project.json without asking");
	assert.deepEqual(slot.projectFiles, ["default.project.json", "clash.project.json", "test.project.json"], "the folder's project files come with the status");
	write(join(lib, "bench.project.json"), JSON.stringify({ name: `LibbyBench-${process.pid}`, tree: tree("tests") }));
	await until("a new project file in the list", async () =>
		(await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!.projectFiles.includes("bench.project.json"),
	);
	const started = await call<SlotView>("POST", `/slots/${slot.id}/start`);
	assert.equal(started.state, "running");

	const changed = await call<SlotView>("PUT", `/slots/${slot.id}/project-file`, { projectFile: "test.project.json" });
	assert.equal(changed.projectFile, "test.project.json");
	assert.equal(changed.projectName, `LibbyTests-${process.pid}`, "takes the new file's name");
	assert.equal(changed.state, "running", "a serving project serves the new file");
	assert.notEqual(changed.sessionId, started.sessionId, "a new Rojo session");
	assert.equal(changed.port, started.port, "the port comes from the repo, not the file");
	const info = await fetch(`http://127.0.0.1:${changed.port}/api/rojo`).then((r) => r.arrayBuffer());
	assert.match(Buffer.from(info).toString("latin1"), new RegExp(`LibbyTests-${process.pid}`), "Rojo reports the new project's name");

	await assert.rejects(call("PUT", `/slots/${slot.id}/project-file`, { projectFile: "clash.project.json" }), /already named/);
	await assert.rejects(call("PUT", `/slots/${slot.id}/project-file`, { projectFile: "..\\x.project.json" }), /file name/);
	assert.equal((await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!.projectFile, "test.project.json", "a refused change keeps the file");

	await call("POST", `/slots/${slot.id}/stop`);
	const back = await call<SlotView>("PUT", `/slots/${slot.id}/project-file`, { projectFile: "default.project.json" });
	assert.equal(back.state, "stopped", "a stopped project only records the change");
	assert.equal(back.projectName, `Libby-${process.pid}`);

	await call("DELETE", `/slots/${slot.id}`);
	await call("DELETE", `/slots/${solo.id}`);
});

test("removing a project that pushed another off its port says so first, then moves it back", async () => {
	const [one, two] = await Promise.all([makeRepo("MoveOne"), makeRepo("MoveTwo")]);
	const a = await call<SlotView>("POST", "/slots", { path: one });
	const own = a.port;
	await call("POST", `/slots/${a.id}/start`);

	// Two claims One's hashed port with servePort, so One is pushed to the next free port
	const project = JSON.parse(readFileSync(join(two, "default.project.json"), "utf8"));
	project.servePort = own;
	writeFileSync(join(two, "default.project.json"), JSON.stringify(project));
	const b = await call<SlotView>("POST", "/slots", { path: two });
	const pushed = await until("One pushed off its port", async () => {
		const view = (await call<SlotView[]>("GET", "/slots")).find((slot) => slot.id === a.id)!;
		return view.port !== own && view.state === "running" && view;
	}, 30000);
	assert.equal((await call<SlotView[]>("GET", "/slots")).find((slot) => slot.id === b.id)!.port, own);

	assert.deepEqual(await call("GET", `/slots/${b.id}/port-moves-on-remove`), [
		{ id: a.id, projectName: a.projectName, from: pushed.port, to: own, serving: true },
	]);
	assert.deepEqual(await call("GET", `/slots/${a.id}/port-moves-on-remove`), [], "a servePort never moves");
	await assert.rejects(call("GET", "/slots/nope/port-moves-on-remove"), /No project/);

	await call("DELETE", `/slots/${b.id}`);
	const back = await until("One back on its own port", async () => {
		const view = (await call<SlotView[]>("GET", "/slots")).find((slot) => slot.id === a.id)!;
		return view.port === own && view.state === "running" && view;
	}, 30000);
	assert.match(back.warnings.join("\n"), new RegExp(`Port moved from ${pushed.port} to ${own}`));

	await call("POST", `/slots/${a.id}/stop`);
	await call("DELETE", `/slots/${a.id}`);
});

test("robustness: events stream, racing adds, work after a remove, a deleted served worktree, foreign Hosts", async () => {
	const dir = await makeRepo("Sturdy");

	// the panel's stream: a snapshot at once, then one on every change
	const snapshots: Snapshot[] = [];
	const stream = new AbortController();
	const reading = (async () => {
		const response = await fetch(api + "/events", { signal: stream.signal });
		const reader = response.body!.getReader();
		let buffer = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			buffer += new TextDecoder().decode(value);
			let end: number;
			while ((end = buffer.indexOf("\n\n")) >= 0) {
				const event = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (event.startsWith("data: ")) snapshots.push(JSON.parse(event.slice(6)) as Snapshot);
			}
		}
	})().catch(() => undefined);
	await until("first snapshot", async () => snapshots.length > 0);

	// two adds of one repo at once register it once
	const results = await Promise.allSettled([call<SlotView>("POST", "/slots", { path: dir }), call<SlotView>("POST", "/slots", { path: dir })]);
	assert.equal(results.filter((result) => result.status === "fulfilled").length, 1, "one add wins");
	assert.match(String((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason), /already registered/);
	const slot = (results.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<SlotView>).value;
	assert.equal((await call<SlotView[]>("GET", "/slots")).filter((view) => view.repoPath === slot.repoPath).length, 1);
	await until("the add reaches the stream", async () => snapshots.at(-1)!.slots.some((view) => view.id === slot.id));

	// a start pushes starting, then running, without anyone asking
	await call("POST", `/slots/${slot.id}/start`);
	await until("running in the stream", async () => snapshots.at(-1)!.slots.find((view) => view.id === slot.id)?.state === "running");

	// a worktree with no Packages is served borrowed; deleting it must not take the service down
	gitIn(dir, "branch", "doomed");
	const doomed = join(root, "wt-doomed");
	gitIn(dir, "worktree", "add", "-q", doomed, "doomed");
	write(join(dir, "Packages", "Dep.luau"), "return 1\n");
	const project = JSON.parse(readFileSync(join(dir, "default.project.json"), "utf8"));
	project.tree.ReplicatedStorage = { $className: "ReplicatedStorage", Packages: { $path: "Packages" } };
	for (const tree of [dir, doomed]) writeFileSync(join(tree, "default.project.json"), JSON.stringify(project));
	await call("POST", `/slots/${slot.id}/switch`, { target: { kind: "worktree", path: doomed } });
	assert.equal((await call<SlotView[]>("GET", "/slots")).find((view) => view.id === slot.id)!.mode, "borrowed");
	rmSync(doomed, { recursive: true, force: true });
	await sleep(3000);
	assert.ok((await fetch(api + "/health")).ok, "the service is still up");
	await call("POST", `/slots/${slot.id}/switch`, { target: { kind: "worktree", path: dir } });
	await call("POST", `/slots/${slot.id}/stop`);
	await until("stopped in the stream", async () => snapshots.at(-1)!.slots.find((view) => view.id === slot.id)?.state === "stopped");

	// a Start queued behind a Remove is refused rather than serving a removed project; removing a
	// serving project takes a moment (stop rojo, wait for its port), so the Start sent just after it
	// is queued behind it
	await call("POST", `/slots/${slot.id}/start`);
	const removing = call("DELETE", `/slots/${slot.id}`);
	await sleep(50);
	const starting = call("POST", `/slots/${slot.id}/start`);
	await removing;
	await assert.rejects(starting, /removed|No project/);
	assert.equal((await call<SlotView[]>("GET", "/slots")).some((view) => view.id === slot.id), false);

	// only programs on this machine: a DNS-rebinding Host or a web page's Origin is refused
	const status = (headers: Record<string, string>) =>
		new Promise<number>((done, fail) => {
			const request = httpRequest({ host: "127.0.0.1", port: API_PORT, path: "/slots", headers }, (response) => {
				response.resume();
				done(response.statusCode ?? 0);
			});
			request.on("error", fail);
			request.end();
		});
	assert.equal(await status({ host: `attacker.example:${API_PORT}` }), 403);
	assert.equal(await status({ origin: "http://localhost:5173" }), 403);
	assert.equal(await status({}), 200);

	stream.abort();
	await reading;
});

test("opening places (spec 009): off by default, only a project's own places, several need a placeId", async () => {
	// Refusals only: nothing here may open Studio.
	const dir = await makeRepo("Placey");
	const file = join(dir, "default.project.json");
	const project = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	writeFileSync(file, JSON.stringify({ ...project, servePlaceIds: [111, 222], blockedPlaceIds: [222], placeId: 333 }));
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	assert.deepEqual(
		slot.listedPlaces?.map((place) => [place.placeId, place.open]),
		[
			[111, false],
			[333, false],
		],
		"servePlaceIds then placeId, never a blocked place",
	);

	await assert.rejects(call("POST", `/slots/${slot.id}/places/111/open`), /turned off in Rojo-Hub's settings \(rojoHub\.openPlaces\)/);
	await assert.rejects(call("POST", `/slots/${slot.id}/places/open-all`), /turned off in Rojo-Hub's settings/);
	const off = await tool("open_place", { project: slot.projectName, placeId: 111 });
	assert.ok(off.isError);
	assert.match(off.text, /rojoHub\.openPlaces/);

	await call("PUT", "/settings", { openPlaces: true });
	try {
		await assert.rejects(call("POST", `/slots/${slot.id}/places/999/open`), /Place 999 is not one of .*111, 333/);
		await assert.rejects(call("POST", `/slots/${slot.id}/places/222/open`), /not one of/, "a blocked place is not the project's");
		const several = await tool("open_place", { project: slot.projectName });
		assert.ok(several.isError);
		assert.match(several.text, /several places; pass placeId as one of: .*111.*333/);
		assert.match((await tool("status", {})).text, /places: .*111.*open_place opens one/);
	} finally {
		await call("PUT", "/settings", {});
		await call("DELETE", `/slots/${slot.id}`);
	}
});

test("place requests: a free place is assigned at once; a held one is a request the user moves or declines; release ends it; yolo moves from an unclaimed holder", async () => {
	const placeId = 616161616;
	const [one, two] = await Promise.all([makeRepo("ReqOne"), makeRepo("ReqTwo")]);
	// both projects list the same place
	for (const dir of [one, two]) {
		const file = join(dir, "default.project.json");
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), servePlaceIds: [placeId] }));
	}
	const a = await call<SlotView>("POST", "/slots", { path: one });
	const b = await call<SlotView>("POST", "/slots", { path: two });
	await call("POST", `/slots/${a.id}/start`);
	await call("POST", `/slots/${b.id}/start`);

	type Requests = { id: string; placeId: number; asker: string; holder: string | null; holderClaimed: boolean }[];
	const requests = () => call<Requests>("GET", "/studio/requests");
	const syncedWith = async () => ((await structured("status", {})).studioPlaces as { placeId: number; syncedWith: string | null }[]).find((place) => place.placeId === placeId)?.syncedWith ?? null;
	const ask = (path: string, extra: Record<string, unknown> = {}) => structured("request_place", { path, place_id: placeId, ...extra });

	let plugin: WebSocket | null = null;
	// the handoff number of the latest answer the fake plugin got: a Move or an assignment sends a new one (spec 014)
	let handoff: number | undefined;
	try {
		// the place is not open and nobody holds it: assigned straight away, no notification
		assert.ok(!(await tool("serve_here", { path: one })).isError);
		assert.match((await tool("request_place", { path: two, place_id: placeId })).text, /hold no claim/, "an agent without a claim cannot ask");
		const free = await ask(one);
		assert.equal(free.outcome, "assigned");
		assert.deepEqual(await requests(), []);
		// the panel's own route moves it to the other project, which the open place then syncs with
		await call("PUT", `/studio/places/${placeId}`, { slotId: b.id });
		plugin = new WebSocket(`ws://127.0.0.1:${API_PORT}${STUDIO_PATH}`);
		const socket = plugin;
		socket.onmessage = (event) => {
			const message = JSON.parse(String(event.data)) as StudioMatch | { type: "welcome" | "ping" };
			if (message.type === "welcome") {
				socket.send(JSON.stringify({ type: "hello", protocol: STUDIO_PROTOCOL, pluginVersion: "e2e", placeId: String(placeId), gameId: "1", placeName: "Shared Lobby", unsaved: false, remembered: null }));
			}
			if (message.type === "match" && message.status === "connect" && message.target) {
				handoff = message.target.handoff;
				socket.send(JSON.stringify({ type: "state", connected: { port: message.target.port, projectName: message.target.projectName, sessionId: message.target.sessionId } }));
			}
		};
		await until("the place to sync with ReqTwo", async () => (await syncedWith()) === b.projectName);
		const panelHandoff = handoff;
		assert.equal(typeof panelHandoff, "number", "the panel's assignment hands the place over (spec 014)");

		// both sides see it: the losing project names the holder and suggests request_place
		assert.ok(!(await tool("serve_here", { path: two })).isError, "ReqTwo's agent claims its project");
		const status = await tool("status", { path: one });
		assert.match(status.text, new RegExp(`Shared Lobby \\(${placeId}\\) is synced with ${b.projectName}, which also lists it\\. Call request_place`));

		// one request, however often it is asked; the holder's side sees it, and its claim shows
		assert.equal((await ask(one)).outcome, "pending");
		assert.equal((await ask(one)).outcome, "pending");
		const pending = await requests();
		assert.equal(pending.length, 1, "a repeat call refreshes");
		assert.equal(pending[0].asker, a.projectName);
		assert.equal(pending[0].holder, b.projectName);
		assert.equal(pending[0].holderClaimed, true);
		assert.match((await tool("status", { path: two })).text, new RegExp(`${a.projectName} asked the user to move Shared Lobby \\(${placeId}\\) to it`));
		// the panel's snapshot (the first event of the stream) carries it, and marks the place shared
		const stream = await fetch(`${api}/events`);
		const reader = stream.body!.getReader();
		let text = "";
		while (!text.includes("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
		await reader.cancel();
		const snapshot = JSON.parse(text.slice(text.indexOf("data: ") + 6, text.indexOf("\n\n"))) as Snapshot;
		assert.equal(snapshot.placeRequests?.length, 1, "the panel's snapshot carries it");
		assert.deepEqual(snapshot.studioPlaces?.find((place) => place.placeId === placeId)?.listedBy?.sort(), [a.projectName, b.projectName].sort(), "and marks the place shared");

		// Decline: the agent's next status says so, and a second answer finds nothing
		await call("POST", `/studio/requests/${encodeURIComponent(pending[0].id)}/decline`);
		assert.deepEqual(await requests(), []);
		assert.match((await tool("status", { path: one })).text, /The user declined moving it here\./);
		await assert.rejects(call("POST", `/studio/requests/${encodeURIComponent(pending[0].id)}/move`), /already answered/);
		assert.equal(await syncedWith(), b.projectName, "declining moved nothing");

		// Move, while the agent waits: the place reconnects to the asker and stays assigned
		const waiting = ask(one, { wait: 20 });
		await until("the request again", async () => (await requests()).length === 1);
		await call("POST", `/studio/requests/${encodeURIComponent(pending[0].id)}/move`);
		assert.equal((await waiting).outcome, "moved");
		await until("the place to sync with ReqOne", async () => (await syncedWith()) === a.projectName);
		assert.ok((handoff ?? 0) > (panelHandoff ?? 0), "Move sent a new handoff number, so a synced plugin switches once");
		assert.deepEqual(await requests(), []);
		assert.equal((await ask(one)).outcome, "already");

		// the other agent asks back; releasing ends the request
		assert.equal((await ask(two)).outcome, "pending");
		assert.equal((await requests()).length, 1);
		assert.match((await tool("release", { path: two })).text, /Released/);
		assert.deepEqual(await requests(), [], "release ended it");

		// yolo: ReqOne's agent still holds a claim, so the user is asked; once it lets go, the move is at once and audited
		await call("PUT", "/settings", { yolo: true });
		assert.ok(!(await tool("serve_here", { path: two })).isError);
		assert.equal((await ask(two)).outcome, "pending", "an agent's claim holds under yolo");
		assert.ok(!(await tool("release", { path: one })).isError);
		assert.equal((await ask(two)).outcome, "moved");
		assert.deepEqual(await requests(), []);
		await until("the place to sync with ReqTwo again", async () => (await syncedWith()) === b.projectName);
		const audit = readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { action: string; args: Record<string, unknown>; lifted: boolean });
		const move = audit.find((line) => line.action === "move_place");
		assert.ok(move, "the move is in the audit log");
		assert.deepEqual(move.args, { placeId, from: a.projectName });
		assert.equal((move as { by?: string }).by, "yolo");
		// rojoHub.placeMoves travels with the settings, shows in status, and is kept when a push leaves it out
		assert.equal((await structured("status", {})).placeMoves, "ask");
		await call("PUT", "/settings", { placeMoves: "auto", sourcemaps: false });
		assert.equal((await structured("status", {})).placeMoves, "auto");
		assert.match((await tool("status", {})).text, /Place moves are on automatic/);
		await call("PUT", "/settings", { sourcemaps: false });
		assert.equal((await structured("status", {})).placeMoves, "auto", "a push that omits it keeps it");
		await call("PUT", "/settings", { placeMoves: "ask", sourcemaps: false });
		assert.equal((await structured("status", {})).placeMoves, "ask");
	} finally {
		plugin?.close();
		await call("PUT", "/settings", { yolo: false, sourcemaps: false });
		await tool("release", { path: one });
		await tool("release", { path: two });
		await call("DELETE", `/slots/${a.id}`);
		await call("DELETE", `/slots/${b.id}`);
	}
});

test("agents over MCP: a checkout in a served folder is reported when the same folder is served again, once", async () => {
	const dir = await makeRepo("Checkouty");
	const alpha = join(root, "Checkouty-alpha");
	gitIn(dir, "worktree", "add", "-q", "-b", "alpha", alpha);
	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	await call<SlotView>("POST", `/slots/${slot.id}/start`);
	const first = await tool("serve_here", { path: alpha });
	assert.ok(!first.isError, first.text);
	assert.doesNotMatch(first.text, /was checked out in/);

	gitIn(alpha, "checkout", "-q", "-b", "swapped-under");
	await until("the checkout note", async () => (await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!.warnings.some((warning) => /swapped-under was checked out in Checkouty-alpha/.test(warning)));

	// The same folder again is not a switch, so the note is still there for this answer, which tells the agent what to do instead.
	const again = await tool("serve_here", { path: alpha });
	assert.ok(!again.isError, again.text);
	assert.match(again.text, /swapped-under was checked out in Checkouty-alpha while it was being served/);
	assert.match(again.text, /never check out in a served folder; use new_branch/);

	// Told once: the next serve_here from the folder, and the panel, no longer carry it.
	const third = await tool("serve_here", { path: alpha });
	assert.ok(!third.isError, third.text);
	assert.doesNotMatch(third.text, /was checked out in/);
	assert.ok(!(await call<SlotView[]>("GET", "/slots")).find((entry) => entry.id === slot.id)!.warnings.some((warning) => /was checked out in/.test(warning)));

	await call("DELETE", `/slots/${slot.id}`);
});

test("Rojo 7.8.1: switches, edits and project file changes reach Studio on one session, and a deleted folder does not end it", async () => {
	// Rojo changed the form of the paths it watches in 7.7.1 (spec 018); the tests above pin 7.7.0.
	const dir = join(root, "Newer");
	const tree = join(root, "wt-newer");
	const name = `${projectName}-newer`;
	const file = join(dir, "default.project.json");
	const project = { name, tree: { $className: "DataModel", ServerScriptService: { $className: "ServerScriptService", Game: { $path: "src" } }, ReplicatedStorage: { $className: "ReplicatedStorage", Packages: { $path: "Packages" } } } as Record<string, unknown> };
	mkdirSync(dir, { recursive: true });
	gitIn(dir, "init", "-q", "-b", "main");
	write(join(dir, ".gitignore"), "Packages/\n");
	write(join(dir, "rokit.toml"), '[tools]\nrojo = "rojo-rbx/rojo@7.8.1"\n');
	write(file, JSON.stringify(project));
	write(join(dir, "src", "Foo.luau"), 'return "newer main"\n');
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-q", "-m", "newer main");
	write(join(dir, "Packages", "Dep.luau"), "return 1\n");
	for (const branch of ["one", "two"]) {
		gitIn(dir, "checkout", "-q", "-b", branch, "main");
		write(join(dir, "src", "Foo.luau"), `return "branch ${branch}"\n`);
		gitIn(dir, "commit", "-q", "-am", branch);
	}
	gitIn(dir, "checkout", "-q", "main");
	gitIn(dir, "worktree", "add", "-q", tree, "one");

	const slot = await call<SlotView>("POST", "/slots", { path: dir });
	try {
		const started = await call<SlotView>("POST", `/slots/${slot.id}/start`);
		assert.equal(started.rojoVersion, "7.8.1");
		const get = async (path: string) => decode(new Uint8Array(await (await fetch(`http://localhost:${slot.port}/api/${path}`)).arrayBuffer()));
		const info = (await get("rojo")) as { sessionId: string; rootInstanceId: string };
		const served = async (text: string) => JSON.stringify(((await get(`read/${info.rootInstanceId}`)) as { instances: unknown }).instances).includes(text);
		const switchTo = (target: unknown) => call<SlotView>("POST", `/slots/${slot.id}/switch`, { target });

		// both without Packages, so the second switch rewrites only the borrowed copy
		assert.equal((await switchTo({ kind: "worktree", path: tree })).mode, "borrowed");
		await until("branch one", () => served("branch one"));
		write(join(tree, "src", "Foo.luau"), 'return "one edited"\n');
		await until("an edit in the worktree", () => served("one edited"));
		assert.equal((await switchTo({ kind: "branch", ref: "refs/heads/two" })).mode, "borrowed");
		await until("branch two", () => served("branch two"));

		assert.equal((await switchTo({ kind: "worktree", path: dir })).mode, "native");
		await until("main again", () => served("newer main"));
		write(join(dir, "src", "Foo.luau"), 'return "main edited"\n');
		await until("an edit in the primary", () => served("main edited"));
		project.tree.ServerStorage = { $className: "ServerStorage", ExtraNode: { $path: "src" } };
		write(file, JSON.stringify(project));
		await until("a project file change", () => served("ExtraNode"));

		write(join(dir, "src", "Doomed", "Deeper", "X.luau"), "return 1\n");
		await until("the new folder", () => served("Deeper"));
		rmSync(join(dir, "src", "Doomed"), { recursive: true, force: true });
		await until("the folder gone", async () => !(await served("Deeper")));
		assert.equal(((await get("rojo")) as { sessionId: string }).sessionId, info.sessionId, "one session throughout (rojo-rbx/rojo#1305 is fixed)");
	} finally {
		await call("POST", `/slots/${slot.id}/stop`).catch(() => undefined);
	}
});
