const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), Module = require('node:module');
const { execFileSync } = require('node:child_process');
const { fixture, env } = require('./fixtures.cjs');
const { diffLines, replay, sameChange, textLines } = require('../dist/rebase');
const { GitRepository } = require('../dist/git'), { ReviewService } = require('../dist/review');
const { anchorFor, locate } = require('../dist/anchors');
const { hash } = require('../dist/model');

const text = (value, mode = '100644') => ({ mode, data: Buffer.from(value) });
const absent = () => ({ mode: '000000', data: Buffer.alloc(0) });
const lines = (prefix, count) => Array.from({ length: count }, (_, index) => prefix + index).join('\n') + '\n';
const swap = (value, from, to) => { assert.ok(value.includes(from), from); return value.replace(from, to); };

test('行级比较：前后缀裁剪、滑动归一和超出工作量时放弃', () => {
  assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'x', 'c']), [{ aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 }]);
  // The same inserted line among repeats is placed at its earliest position.
  assert.deepEqual(diffLines(['a', 'x', 'x', 'b'], ['a', 'x', 'x', 'x', 'b']), [{ aStart: 1, aEnd: 1, bStart: 1, bEnd: 2 }]);
  assert.deepEqual(diffLines([], ['a']), [{ aStart: 0, aEnd: 0, bStart: 0, bEnd: 1 }]);
  assert.deepEqual(diffLines(['a'], ['a']), []);
  const many = Array.from({ length: 20000 }, (_, index) => 'l' + index), rewritten = many.map((line, index) => index % 3 ? line : line + '!');
  const started = Date.now();
  assert.equal(diffLines(many, rewritten), undefined, 'a large rewrite is not compared');
  assert.ok(Date.now() - started < 5000);
  assert.equal(textLines(text('a\0b')), undefined); assert.equal(textLines({ mode: '100644', data: Buffer.from([0xff, 0xfe]) }), undefined);
  assert.equal(textLines(text('target', '120000')), undefined); assert.deepEqual(textLines(absent()), []);
});

test('改动等价：允许行号偏移；位置、相邻上游改动、改动内容、增减块和模式变化都要一致', () => {
  const base = lines('line ', 40), reviewed = swap(base, 'line 20\n', 'line 20 mine\n');
  const moved = 'head 1\nhead 2\n' + swap(base, 'line 5\n', 'line 5 upstream\n');
  const pair = (left, right) => ({ left: text(left), right: text(right) });
  assert.ok(sameChange(pair(base, reviewed), pair(moved, swap(moved, 'line 20\n', 'line 20 mine\n'))), 'line offsets');
  const adjacent = swap(base, 'line 21\n', 'line 21 upstream\n');
  assert.ok(!sameChange(pair(base, reviewed), pair(adjacent, swap(adjacent, 'line 20\n', 'line 20 mine\n'))), 'adjacent upstream change');
  assert.ok(!sameChange(pair(base, reviewed), pair(moved, swap(moved, 'line 20\n', 'line 20 other\n'))), 'edited hunk');
  assert.ok(!sameChange(pair(base, reviewed), pair(moved, swap(swap(moved, 'line 20\n', 'line 20 mine\n'), 'line 30\n', 'line 30 new\n'))), 'extra hunk');
  assert.ok(!sameChange(pair(base, reviewed), pair(moved, moved + 'x\n')), 'hunk dropped and another added');
  // Both sides appended at the same point: git reports a conflict, so this needs a re-review.
  const list = '# list\n- one\n', upstream = list + '- upstream\n';
  assert.ok(!sameChange(pair(list, list + '- mine\n'), pair(upstream, upstream + '- mine\n')));
  // Mode-only review stays valid when the base content changed; a different mode change does not.
  assert.ok(sameChange({ left: text(base), right: text(base, '100755') }, { left: text(moved), right: text(moved, '100755') }));
  assert.ok(!sameChange({ left: text(base), right: text(base, '100755') }, { left: text(moved), right: text(moved) }));
  assert.ok(!sameChange({ left: absent(), right: text('new\n') }, { left: text('upstream\n'), right: text('new\n') }), 'upstream added the same path');
  assert.ok(!sameChange({ left: absent(), right: text('new\n') }, { left: absent(), right: text('newer\n') }));
  const binary = (value, mode) => ({ mode: mode || '100644', data: Buffer.from([0, ...Buffer.from(value)]) });
  assert.ok(!sameChange({ left: binary('a'), right: binary('b') }, { left: binary('c'), right: binary('b') }), 'binary content is never inherited');
  assert.ok(!sameChange({ left: text('a', '120000'), right: text('b', '120000') }, { left: text('c', '120000'), right: text('b', '120000') }), 'links are never inherited');
});

test('改动等价：同样的增删行出现在别的位置，不能沿用已审', () => {
  const pair = (left, right) => ({ left: text(left), right: text(right) }), header = '// upstream header\n';
  // A guard moved below the call it protects.
  const run = 'function run() {\n  prepare();\n  deleteAll();\n  finish();\n}\n';
  const guarded = swap(run, '  deleteAll();\n', '  if (!authorized) return;\n  deleteAll();\n');
  assert.ok(sameChange(pair(run, guarded), pair(header + run, header + guarded)), 'the same guard after a base change');
  assert.ok(!sameChange(pair(run, guarded), pair(header + run, header + swap(run, '  deleteAll();\n', '  deleteAll();\n  if (!authorized) return;\n'))), 'guard moved');
  // The same closing brace removed from another block.
  const blocks = 'a {\n  x\n}\nb {\n  y\n}\n';
  assert.ok(!sameChange(pair(blocks, 'a {\n  x\nb {\n  y\n}\n'), pair(header + blocks, header + 'a {\n  x\n}\nb {\n  y\n'), 'another brace removed'));
  // The same one-line change made in a different function.
  const checks = 'function isCached() {\n  return false;\n}\nfunction canDelete() {\n  return false;\n}\n';
  const cached = 'function isCached() {\n  return true;\n}\nfunction canDelete() {\n  return false;\n}\n';
  const deletable = 'function isCached() {\n  return false;\n}\nfunction canDelete() {\n  return true;\n}\n';
  assert.ok(sameChange(pair(checks, cached), pair(header + checks, header + cached)));
  assert.ok(!sameChange(pair(checks, cached), pair(header + checks, header + deletable)), 'same line changed in another function');
  // Deliberately stricter than git: a new function after a() could equally sit just before its closing brace,
  // which touches the upstream edit of a()'s last statement. git merge-file merges this cleanly; we ask for a re-review.
  const two = 'function a() {\n  x();\n}\nfunction b() {\n  y();\n}\n';
  const added = swap(two, '}\nfunction b', '}\nfunction n() {\n  z();\n}\nfunction b');
  const edited = swap(two, '  x();', '  x(1);');
  assert.ok(!sameChange(pair(two, added), pair(edited, swap(added, '  x();', '  x(1);'))), 'insertion next to an upstream edit at an equivalent position');
});

test('重放：把已审改动放到新基点；同一处被新基点改过时显示新基点并计数', () => {
  const base = lines('c', 10), reviewed = swap(base, 'c5\n', 'c5 mine\n');
  const clean = replay({ left: text(base), right: text(reviewed) }, text('top\n' + base));
  assert.equal(clean.conflicts, 0); assert.equal(clean.lines.join('\n'), 'top\n' + reviewed);
  const upstream = swap(base, 'c5\n', 'c5 upstream\n'), overlapped = replay({ left: text(base), right: text(reviewed) }, text(upstream));
  assert.equal(overlapped.conflicts, 1); assert.equal(overlapped.lines.join('\n'), upstream);
  assert.equal(replay({ left: text(base), right: text(reviewed) }, text(reviewed)).conflicts, 0, 'upstream already has the same change');
  const big = lines('b', 300000), changed = swap(big, 'b150000\n', 'b150000 mine\n');
  assert.equal(replay({ left: text(big), right: text(changed) }, text('top\n' + big)).lines.length, 300002, 'large files do not exhaust the call stack');
  assert.equal(replay({ left: text(base), right: binaryLike() }, text(base)), undefined);
  function binaryLike() { return { mode: '100644', data: Buffer.from([0, 1, 2]) }; }
});

test('重放边界：同点插入、相邻改动、上游删掉我改的行或相邻行都算冲突', () => {
  const base = 'a\nb\nc\nd\n', reviewed = (value) => ({ left: text(base), right: text(value) });
  const conflicts = (mine, upstream) => replay(reviewed(mine), text(upstream)).conflicts;
  assert.equal(conflicts('a\nb\nmine\nc\nd\n', 'a\nb\ntheirs\nc\nd\n'), 1, 'both inserted at the same point');
  assert.equal(conflicts('a\nb\nsame\nc\nd\n', 'a\nb\nsame\nc\nd\n'), 0, 'both inserted the same line');
  assert.equal(conflicts('a\nB\nc\nd\n', 'a\nb\nC\nd\n'), 1, 'adjacent modifications');
  assert.equal(conflicts('a\nB\nc\nd\n', 'a\nc\nd\n'), 1, 'upstream deleted the line I modified');
  assert.equal(conflicts('a\nb\nmine\nc\nd\n', 'a\nb\nd\n'), 1, 'upstream deleted the line next to my insertion');
  assert.equal(conflicts('A\nb\nc\nd\n', 'a\nb\nc\nD\n'), 0, 'separated by an unchanged line');
  // Among repeated lines a change can sit at several equivalent positions; touching any of them conflicts.
  const functions = 'function a() {\n  x();\n}\nfunction b() {\n  x();\n}\n';
  const audited = { left: text(functions), right: text(swap(functions, 'function b() {\n  x();\n', 'function b() {\n  x();\n  audit();\n')) };
  assert.equal(replay(audited, text('function a() {\n  x();\n}\n')).conflicts, 1, 'upstream removed the function the line was added to');
  assert.ok(!sameChange(audited, { left: text('function a() {\n  x();\n}\n'), right: text('function a() {\n  x();\n  audit();\n}\n') }));
  const repeated = { left: text('x\nx\nx\ny\n'), right: text('x\nx\ny\n') };
  assert.equal(replay(repeated, text('x\nx\nx\nY\n')).conflicts, 1, 'a deleted repeat could be the one next to the upstream change');
});

test('与 git merge-file 对照：重放无冲突时，git 也能合并出相同内容（固定种子）', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cr-merge-oracle-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let seed = 4242;
  const random = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  // Repetitive lines, as in real code, make equivalent alignments common.
  const words = ['{', '}', '', 'x();', 'y();', 'return;'];
  const sample = () => Array.from({ length: random(20) }, () => words[random(words.length)]);
  const edit = (from) => {
    const result = [...from];
    for (let count = 1 + random(4); count > 0; count--) {
      const at = random(result.length + 1), kind = random(3);
      if (kind === 0 || !result.length) result.splice(at, 0, words[random(words.length)]);
      else if (kind === 1) result.splice(Math.min(at, result.length - 1), 1);
      else result[Math.min(at, result.length - 1)] = words[random(words.length)];
    }
    return result;
  };
  const file = (name, lines) => { const target = path.join(folder, name); require('node:fs').writeFileSync(target, lines.map(line => line + '\n').join('')); return target; };
  let compared = 0;
  for (let round = 0; round < 200; round++) {
    const base = sample(), mine = edit(base), upstream = edit(base);
    const asText = lines => text(lines.map(line => line + '\n').join(''));
    const replayed = replay({ left: asText(base), right: asText(mine) }, asText(upstream));
    if (replayed.conflicts) continue;
    let output;
    try { output = execFileSync('git', ['merge-file', '-p', file('upstream', upstream), file('base', base), file('mine', mine)], { cwd: folder, env, encoding: 'utf8' }); }
    catch (error) {
      assert.ok(error.status > 0 && error.status < 128, 'git merge-file failed to run');
      // git may still mark a region where both sides made the identical change; resolve exactly those.
      output = error.stdout.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n/gm, (block, ours, theirs) => {
        assert.equal(ours, theirs, 'replay reported no conflict where git sees different changes:\n' + JSON.stringify({ base, mine, upstream }));
        return ours;
      });
    }
    assert.equal(replayed.lines.join('\n'), output, JSON.stringify({ base, mine, upstream }));
    compared++;
  }
  assert.ok(compared > 60, 'enough conflict-free samples: ' + compared);
});

test('固定种子性质检查：行级比较可还原，空改动重放等于原样', () => {
  let seed = 20261211;
  const random = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  const sample = () => Array.from({ length: random(25) }, () => 'xyz'[random(3)] + random(3));
  const edit = (from) => {
    const result = [...from];
    for (let count = random(6); count > 0; count--) {
      const at = random(result.length + 1), kind = random(3);
      if (kind === 0) result.splice(at, 0, 'n' + random(5)); else if (kind === 1 && result.length) result.splice(Math.min(at, result.length - 1), 1);
      else if (result.length) result[Math.min(at, result.length - 1)] = 'm' + random(5);
    }
    return result;
  };
  for (let round = 0; round < 1500; round++) {
    const a = sample(), b = edit(a), c = edit(a);
    const hunks = diffLines(a, b), rebuilt = [];
    let cursor = 0;
    for (const hunk of hunks) {
      assert.ok(hunk.aStart >= cursor && hunk.aEnd >= hunk.aStart && hunk.bEnd >= hunk.bStart);
      rebuilt.push(...a.slice(cursor, hunk.aStart), ...b.slice(hunk.bStart, hunk.bEnd)); cursor = hunk.aEnd;
    }
    assert.deepEqual([...rebuilt, ...a.slice(cursor)], b, 'hunks rebuild the right side');
    // Compare in the text form: an empty file is one empty line.
    const [left, right, other] = [a, b, c].map(value => text(value.join('\n'))), asText = value => value.join('\n').split('\n');
    assert.deepEqual(replay({ left, right }, left), { lines: asText(b), conflicts: 0 }, 'replay onto the same base');
    assert.deepEqual(replay({ left, right: left }, other), { lines: asText(c), conflicts: 0 }, 'an empty change leaves the new base');
    assert.ok(sameChange({ left, right }, { left, right }), 'reflexive');
  }
});

/**
 * Feature branch reviewed at base M0; upstream adds commits; the feature branch is rebased onto the
 * new upstream with one conflict resolved by hand. All repositories are temporary and synthetic.
 */
async function rebased(t) {
  const f = await fixture(t, {
    'src/keep.txt': lines('k', 10), 'src/shared.txt': lines('s', 40), 'src/conflict.txt': lines('c', 10),
    'src/upstream.txt': 'u\n', 'docs/list.md': '# list\n- one\n'
  });
  const files = {
    keep: swap(lines('k', 10), 'k3\n', 'k3 feature\n'), shared: swap(lines('s', 40), 's10\n', 's10 feature\n'),
    conflict: swap(lines('c', 10), 'c5\n', 'c5 feature\n'), list: '# list\n- one\n- feature\n', added: 'added\n'
  };
  await f.write('src/keep.txt', files.keep); await f.write('src/shared.txt', files.shared); await f.write('src/conflict.txt', files.conflict);
  await f.write('docs/list.md', files.list); await f.write('src/added.txt', files.added);
  f.git('add', '-A'); f.git('commit', '-qm', 'feature work');
  await f.service.choose(await f.repo.forkPoint('main'), 'main 的分叉基点');
  await f.mark(f.service.view.files.map(file => file.path));
  const session = f.service.view.session;
  await f.service.add(f.service.selection('src/keep.txt'), '文件评论');
  const shared = f.service.selection('src/shared.txt'), conflict = f.service.selection('src/conflict.txt');
  await f.service.add(shared, '跟随行号', anchorFor(shared.pair.right, 'right', 10, 10));
  await f.service.add(conflict, '冲突处', anchorFor(conflict.pair.right, 'right', 5, 5));
  // Upstream moves on.
  f.git('switch', '-q', 'main');
  const upstream = { shared: 'h0\nh1\n' + swap(lines('s', 40), 's30\n', 's30 upstream\n'), conflict: swap(lines('c', 10), 'c5\n', 'c5 upstream\n'), list: '# list\n- one\n- upstream\n' };
  await f.write('src/shared.txt', upstream.shared); await f.write('src/conflict.txt', upstream.conflict);
  await f.write('src/upstream.txt', 'u2\n'); await f.write('docs/list.md', upstream.list);
  f.git('add', '-A'); f.git('commit', '-qm', 'upstream work');
  const newBase = f.git('rev-parse', 'HEAD');
  // The feature branch after `git rebase main`, with the conflict in src/conflict.txt resolved by hand.
  f.git('switch', '-qC', 'feature', 'main');
  await f.write('src/keep.txt', files.keep); await f.write('src/shared.txt', swap(upstream.shared, 's10\n', 's10 feature\n'));
  await f.write('src/conflict.txt', swap(upstream.conflict, 'c5 upstream\n', 'c5 feature + upstream\n'));
  await f.write('docs/list.md', upstream.list + '- feature\n'); await f.write('src/added.txt', files.added);
  f.git('add', '-A'); f.git('commit', '-qm', 'feature work (rebased)');
  await f.service.refresh();
  const catalog = path.join(f.storage, hash(f.root), 'reviews.json'), state = path.join(f.storage, hash(f.root), session.id, 'state.json');
  return { ...f, session, oldBase: session.base, newBase, catalog, state };
}
const row = (f, file) => f.service.view.files.find(item => item.path === file);

test('切换基点：同一条 CR 沿用已审和评论，只把真正变化的文件标为需复审', async t => {
  const f = await rebased(t);
  // Before switching, upstream work shows up and the shared file looks changed.
  assert.ok(row(f, 'src/upstream.txt'), 'upstream changes appear while the old base is kept');
  assert.equal(row(f, 'src/shared.txt').status, 'changed');
  const records = await fs.readFile(f.state), stale = f.service.selection('src/keep.txt');
  const comments = f.service.view.notes.comments.map(comment => comment.id).sort();
  const result = await f.service.rebase(f.newBase, 'main 的分叉基点', { session: f.session.id, base: f.oldBase });
  assert.equal(f.service.view.session.id, f.session.id); assert.equal(f.service.view.session.base, f.newBase);
  assert.equal(row(f, 'src/upstream.txt'), undefined, 'upstream-only files leave the diff');
  assert.deepEqual(['src/keep.txt', 'src/added.txt'].map(file => [row(f, file).status, !!row(f, file).inherited]), [['reviewed', false], ['reviewed', false]]);
  assert.deepEqual([row(f, 'src/shared.txt').status, row(f, 'src/shared.txt').inherited], ['reviewed', true]);
  // Upstream appended at the same point; like a git conflict, this needs a re-review.
  assert.deepEqual([row(f, 'docs/list.md').status, row(f, 'docs/list.md').rebased], ['changed', true]);
  assert.equal(row(f, 'src/conflict.txt').status, 'changed'); assert.equal(row(f, 'src/conflict.txt').rebased, true);
  assert.deepEqual({ ...result, session: undefined }, { session: undefined, previous: { base: f.oldBase, label: 'main 的分叉基点' }, reviewed: 3, inherited: 1, changed: 2, pending: 0, comments: 3, unplaced: 1 });
  assert.deepEqual(f.service.view.notes.comments.map(comment => comment.id).sort(), comments, 'comments keep their CR');
  const where = body => { const comment = f.service.view.notes.comments.find(item => item.body === body); return locate(comment.anchor, row(f, comment.path)); };
  assert.deepEqual(where('跟随行号'), { kind: 'moved', start: 12, end: 12 });
  assert.equal(where('冲突处').kind, 'changed');
  assert.deepEqual(await fs.readFile(f.state), records, 'reviewed records are not rewritten');
  assert.equal(JSON.parse(await fs.readFile(f.catalog + '.bak', 'utf8')).sessions[0].base, f.oldBase, 'the previous catalog is the backup');
  const review = JSON.parse(await fs.readFile(f.service.comments.reviewFile(f.service.view.session), 'utf8'));
  assert.equal(review.base, f.newBase, 'the Agent handoff names the new base');
  // A page opened under the old base cannot write to the switched CR.
  await assert.rejects(f.service.add(stale, '旧页面'), /基点已切换/);
  // The replayed reviewed change differs from the current file only in the hand-resolved line.
  const previous = await f.service.previous('src/conflict.txt'), current = row(f, 'src/conflict.txt');
  const replayed = replay(previous, current.left);
  assert.equal(replayed.conflicts, 1);
  assert.deepEqual(diffLines(replayed.lines, current.right.data.toString().split('\n')), [{ aStart: 5, aEnd: 6, bStart: 5, bEnd: 6 }]);
  // The inheritance is derived from stored data, so a new process sees the same state.
  const reopened = new ReviewService(await GitRepository.open(f.root), f.storage); await reopened.start();
  assert.deepEqual(reopened.view.files.map(file => [file.path, file.status, !!file.inherited]), f.service.view.files.map(file => [file.path, file.status, !!file.inherited]));
  // Any later edit of an inherited file needs a re-review; restoring the content inherits again.
  const sharedNow = await fs.readFile(path.join(f.root, 'src/shared.txt'), 'utf8');
  await f.write('src/shared.txt', sharedNow + 'later\n'); await f.service.refresh();
  assert.deepEqual([row(f, 'src/shared.txt').status, !!row(f, 'src/shared.txt').inherited], ['changed', false]);
  await f.write('src/shared.txt', sharedNow); await f.service.openFile('src/shared.txt');
  assert.deepEqual([row(f, 'src/shared.txt').status, row(f, 'src/shared.txt').inherited], ['reviewed', true], 'the single-file read judges as well');
  // Marking after the switch records the new pair; switching back restores the old base and leaves records otherwise intact.
  await f.mark(['src/conflict.txt']); assert.equal(row(f, 'src/conflict.txt').status, 'reviewed'); assert.equal(row(f, 'src/conflict.txt').rebased, undefined);
  await f.service.rebase(f.oldBase, 'main 的分叉基点', { session: f.session.id, base: f.newBase });
  assert.equal(f.service.view.session.id, f.session.id); assert.equal(f.service.view.session.base, f.oldBase);
  assert.equal(row(f, 'src/keep.txt').status, 'reviewed');
});

test('切换失败不落盘：相同基点、目标已被占用、扫描或快照失败、陈旧窗口和归档', async t => {
  const f = await rebased(t), expected = { session: f.session.id, base: f.oldBase };
  const before = await fs.readFile(f.catalog);
  const unchanged = async () => { assert.deepEqual(await fs.readFile(f.catalog), before); await f.service.refresh(); assert.equal(f.service.view.session.base, f.oldBase); };
  await assert.rejects(f.service.rebase(f.oldBase, 'same', expected), /相同/); await unchanged();
  await assert.rejects(f.service.rebase('refs/heads/missing', 'missing', expected), /Git 读取失败/); await unchanged();
  await assert.rejects(f.service.rebase(f.newBase, 'x', { ...expected, base: f.newBase }), /已改变/); await unchanged();
  const scan = f.repo.scan;
  f.repo.scan = async () => { throw new Error('模拟扫描失败'); };
  try { await assert.rejects(f.service.rebase(f.newBase, 'x', expected), /模拟扫描失败/); } finally { f.repo.scan = scan; }
  await unchanged();
  // Another window switched the same CR first.
  const other = new ReviewService(await GitRepository.open(f.root), f.storage); await other.start();
  await other.rebase(f.newBase, 'other window', expected);
  await assert.rejects(f.service.rebase(f.newBase, 'x', expected), /基点已切换|已改变/);
  await assert.rejects(f.service.state.rebase(f.session.id, f.oldBase, 'x', f.session.branch, f.oldBase), /其他窗口/);
  await other.rebase(f.oldBase, 'main 的分叉基点', { session: f.session.id, base: f.newBase }); await f.service.refresh();
  // Another CR of this branch already uses the target base.
  await f.service.choose(f.newBase, '另一轮'); const second = f.service.view.session.id;
  await f.service.openReview(f.session.id); const occupied = await fs.readFile(f.catalog);
  await assert.rejects(f.service.rebase(f.newBase, 'x', expected), /已有以该提交为基点的 CR（另一轮）/);
  assert.deepEqual(await fs.readFile(f.catalog), occupied); assert.notEqual(second, f.session.id);
  // A damaged snapshot stops the switch before anything is saved.
  const blobs = path.join(f.storage, hash(f.root), f.session.id, 'blobs'), blob = (await fs.readdir(blobs))[0];
  const data = await fs.readFile(path.join(blobs, blob)); await fs.writeFile(path.join(blobs, blob), 'damaged');
  await assert.rejects(f.service.rebase(f.newBase, 'x', expected));
  assert.deepEqual(await fs.readFile(f.catalog), occupied); await fs.writeFile(path.join(blobs, blob), data);
  await f.service.deleteReview(f.session.id, true);
  await assert.rejects(f.service.rebase(f.newBase, 'x', expected), /已改变/);
  await assert.rejects(f.service.state.rebase(f.session.id, f.newBase, 'x', f.session.branch, f.oldBase), /已归档/);
  await f.service.purgeReview(f.session.id);
  await assert.rejects(f.service.state.rebase(f.session.id, f.newBase, 'x', f.session.branch, f.oldBase), /永久删除/);
});

test('读取失败的视图标明本轮读到的 CR，不混入另一条 CR 的评论', async t => {
  const f = await rebased(t);
  f.git('switch', '-qc', 'other', f.newBase); await f.service.choose(f.newBase, '另一分支'); const other = f.service.view.session;
  f.git('switch', '-q', 'feature'); await f.service.refresh();
  assert.equal(f.service.view.session.id, f.session.id); assert.equal(f.service.view.notes.comments.length, 3);
  f.git('switch', '-q', 'other');
  const scan = f.repo.scan; f.repo.scan = async () => { throw new Error('模拟扫描失败'); };
  try { await assert.rejects(f.service.refresh(), /模拟扫描失败/); } finally { f.repo.scan = scan; }
  assert.equal(f.service.view.session.id, other.id); assert.equal(f.service.view.branch.label, 'other');
  assert.equal(f.service.view.notes.comments.length, 0, 'comments of the CR on another branch are not shown');
  assert.equal(f.service.view.baseCommit, undefined);
  assert.equal(await f.service.previous('src/keep.txt'), undefined, 'records of the other CR are dropped');
});

test('旧基点读取失败（如差异超限）时仍能切走，树保留对比起点；切换后刷新失败会说明已切换', async t => {
  const f = await rebased(t), scan = f.repo.scan.bind(f.repo);
  f.repo.scan = async (base, ...rest) => { if (base === f.oldBase) throw new Error('本次差异超过 80 MiB，请选择更近的基点'); return scan(base, ...rest); };
  await assert.rejects(f.service.refresh(), /80 MiB/);
  assert.equal(f.service.view.session.id, f.session.id, 'the failed view still names its CR');
  const { ReviewTree } = loadTree();
  const tree = new ReviewTree(); tree.render(f.service.view);
  assert.deepEqual(tree.nodes.map(node => node.kind), ['message', 'base']); assert.equal(tree.nodes[0].retry, true);
  const result = await f.service.rebase(f.newBase, 'main 的分叉基点', { session: f.session.id, base: f.oldBase });
  assert.equal(f.service.view.error, undefined); assert.equal(result.inherited, 1);
  // The switch is saved even if the following refresh fails, and the error says so.
  f.repo.scan = scan;
  const refresh = f.service.refresh.bind(f.service); let calls = 0;
  f.service.refresh = async () => { if (++calls === 1) throw new Error('模拟读取失败'); return refresh(); };
  await assert.rejects(f.service.rebase(f.oldBase, 'back', { session: f.session.id, base: f.newBase }), /已切换到新基点 \w{8}，但刷新失败：模拟读取失败/);
  assert.equal((await f.service.state.active(f.session.branch)).base, f.oldBase);
  // The branch changes while the switch refreshes: the saved switch is reported the same way.
  f.service.refresh = async () => { f.git('switch', '-qc', 'elsewhere'); return refresh(); };
  const error = await f.service.rebase(f.newBase, 'again', { session: f.session.id, base: f.oldBase }).then(() => undefined, value => value);
  assert.match(error.message, /已切换到新基点 \w{8}，但刷新失败：分支或当前 CR 已改变/);
  assert.deepEqual(error.previous, { base: f.oldBase, label: 'back' }); assert.equal(error.base, f.newBase);
  f.git('switch', '-q', 'feature'); assert.equal((await f.service.state.active(f.session.branch)).base, f.newBase);
});
function loadTree() {
  const mock = { EventEmitter: Emitter, ThemeColor: class {}, ThemeIcon: class { static File = {}; }, TreeItem: class {},
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, TreeItemCheckboxState: { Checked: 1, Unchecked: 0 },
    Uri: { from: value => ({ ...value, toString: () => value.scheme + '://' + value.authority + value.path }) } };
  delete require.cache[require.resolve('../dist/tree')];
  const previous = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? mock : previous.call(this, id, ...args); };
  try { return require('../dist/tree'); } finally { Module._load = previous; }
}

const disposable = () => ({ dispose() {} });
class Emitter { listeners = []; event = fn => { this.listeners.push(fn); return disposable(); }; fire(value) { this.listeners.forEach(fn => fn(value)); } dispose() {} }
function load(mock) {
  for (const file of ['extension', 'tree', 'history', 'settings', 'panel', 'commit-picker']) delete require.cache[require.resolve('../dist/' + file)];
  const previous = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? mock : previous.call(this, id, ...args); };
  try { return require('../dist/extension'); } finally { Module._load = previous; }
}

test('编辑器入口：点击对比起点切换基点、来源分支排前、摘要与撤销、增量视图和旧页面', async t => {
  const f = await rebased(t), calls = [], errors = [], infos = [];
  let provider, editor, pick, input, answer, errorAnswer, warn;
  const warnings = [];
  const memory = () => { const map = new Map(); return { get: key => map.get(key), update: async (key, value) => { map.set(key, value); } }; };
  const mock = {
    EventEmitter: Emitter, ThemeColor: class { constructor(id) { this.id = id; } }, ThemeIcon: class { static File = {}; constructor(id) { this.id = id; } },
    TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, TreeItemCheckboxState: { Checked: 1, Unchecked: 0 },
    Uri: { file: fsPath => ({ fsPath, scheme: 'file', toString: () => fsPath }), from: value => ({ ...value, toString: () => value.scheme + '://' + value.authority + value.path }) },
    Range: class {}, ExtensionMode: { Test: 3 }, extensions: { getExtension: () => undefined },
    env: { clipboard: { writeText: async () => {} } },
    workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [{ uri: { fsPath: f.root } }],
      registerTextDocumentContentProvider: (_scheme, value) => { provider = value; return disposable(); },
      onDidSaveTextDocument: disposable, onDidChangeTextDocument: disposable, onDidCloseTextDocument: disposable },
    window: {
      createTreeView: () => ({ ...disposable(), visible: false, selection: [], onDidChangeVisibility: disposable, onDidChangeCheckboxState: disposable, reveal: async () => {} }),
      registerFileDecorationProvider: disposable, registerWebviewViewProvider: disposable, onDidChangeActiveTextEditor: disposable,
      showErrorMessage: async (text, ...actions) => { errors.push(text); return errorAnswer?.(text, actions); },
      showInformationMessage: async (text, ...actions) => { infos.push([text, actions]); return answer?.(text, actions); },
      showWarningMessage: async (text, options, ...actions) => { warnings.push([text, options, actions]); return warn?.(actions); },
      showQuickPick: async (items, options) => pick?.(items, options), showInputBox: async options => input?.(options),
      get activeTextEditor() { return editor; }
    },
    commands: { registerCommand: (name, handler) => { commands.set(name, handler); return disposable(); }, executeCommand: async (...args) => { calls.push(args); } }
  };
  const commands = new Map(), { ReviewExtension } = load(mock);
  const context = { extensionPath: path.resolve(__dirname, '..'), globalStorageUri: { fsPath: f.storage }, workspaceState: memory(), globalState: memory() };
  const app = new ReviewExtension(context); t.after(() => app.dispose()); await app.ready; await app.whenIdle();
  const manifest = require('../package.json');
  assert.ok(manifest.contributes.commands.some(item => item.command === 'codeReview.rebase'));
  assert.ok(manifest.contributes.menus['view/item/context'].some(item => item.command === 'codeReview.rebase' && /comparisonBase/.test(item.when)));
  const base = app.tree.getTreeItem(app.tree.nodes[0]);
  assert.equal(base.command.command, 'codeReview.rebase'); assert.match(base.tooltip, /已审和评论沿用/);
  // Open a full Diff under the old base; it must not stay a comment target after the switch.
  const node = () => app.tree.nodes.flatMap(function all(item) { return [item, ...(item.children || []).flatMap(all)]; }).find(item => item.path === 'src/conflict.txt');
  await commands.get('codeReview.open')(node()); await app.whenIdle();
  const oldDiff = calls.findLast(call => call[0] === 'vscode.diff');
  let options;
  pick = (items, value) => { options = { items, value }; return items[0]; };
  await commands.get('codeReview.rebase')(); await app.whenIdle();
  assert.equal(options.value.title, '切换当前 CR 的基点');
  assert.equal(options.items[0].source.ref, 'refs/heads/main'); assert.equal(options.items[0].description, '当前 CR 的来源');
  assert.ok(!options.items.some(item => item.source?.ref === 'refs/heads/feature'), 'the reviewed branch itself is not offered');
  assert.ok(options.items.at(-1).enterReference && options.items.at(-2).chooseCommit);
  assert.equal(app.service.view.session.id, f.session.id); assert.equal(app.service.view.session.base, f.newBase);
  const [summary, actions] = infos.at(-1);
  assert.match(summary, /已审 3 个文件（其中 1 个沿用切换前的已审），需复审 2 个，待审 0 个。评论 3 条全部保留，其中 1 条代码位置待确认/);
  assert.deepEqual(actions, ['撤销切换']);
  const file = app.tree.getTreeItem(node());
  assert.match(file.description, /^需复审/); assert.match(file.tooltip, /与上次已审改动的差别/);
  const shared = app.tree.nodes.flatMap(function all(item) { return [item, ...(item.children || []).flatMap(all)]; }).find(item => item.path === 'src/shared.txt');
  assert.match(app.tree.getTreeItem(shared).description, /沿用已审/);
  // The stale Diff no longer accepts code comments.
  editor = { document: { uri: oldDiff[1], isDirty: false }, selection: { isEmpty: false, start: { line: 5 }, end: { line: 5, character: 3 } } };
  await commands.get('codeReview.commentSelection')(); await app.whenIdle();
  assert.match(errors.at(-1), /完整 Diff 中选中代码/); editor = undefined;
  // Only the hand-resolved line differs from the replayed reviewed change.
  pick = (items, value) => { options = { items, value }; return items.find(item => item.side === 'replay'); };
  await commands.get('codeReview.since')(node()); await app.whenIdle();
  assert.deepEqual(options.items.map(item => item.side), ['replay', 'right', 'left']);
  const diff = calls.findLast(call => call[0] === 'vscode.diff');
  assert.match(diff[3], /上次已审（放到新基点）/);
  assert.match(provider.provideTextDocumentContent(diff[1]), /c5 upstream/); assert.match(provider.provideTextDocumentContent(diff[2]), /c5 feature \+ upstream/);
  assert.match(infos.at(-1)[0], /1 处改动与新基点的改动重叠/);
  // A typed reference uses the commit it names; undo returns to the previous base.
  pick = items => items.find(item => item.enterReference); input = () => 'main~1';
  answer = (_text, actions) => actions[0];
  await commands.get('codeReview.rebase')(); await app.whenIdle(); await new Promise(resolve => setImmediate(resolve)); await app.whenIdle();
  assert.equal(app.service.view.session.base, f.newBase, 'undo returned to the base before this switch');
  assert.match(infos.at(-1)[0], /已切回原基点/);
  assert.equal(errors.length, 1);
  answer = undefined;
  // Same base: nothing to do.
  pick = items => items[0]; await commands.get('codeReview.rebase')(); await app.whenIdle();
  assert.match(infos.at(-1)[0], /相同/);
  // The refresh after a switch fails: the switch is saved, and the error offers the way back.
  const refresh = app.service.refresh.bind(app.service); let failures = 1;
  app.service.refresh = async () => { if (failures-- > 0) throw new Error('模拟读取失败'); return refresh(); };
  pick = items => items.find(item => item.enterReference); input = () => 'main~1';
  errorAnswer = (_text, actions) => actions[0];
  await commands.get('codeReview.rebase')(); await app.whenIdle(); await new Promise(resolve => setImmediate(resolve)); await app.whenIdle();
  assert.match(errors.at(-1), /已切换到新基点 \w{8}，但刷新失败：模拟读取失败/);
  assert.equal(errors.length, 2, 'the failure is reported once');
  assert.equal(app.service.view.session.base, f.newBase, 'undo after a failed refresh returned to the previous base');
  assert.equal(app.service.view.error, undefined); assert.match(infos.at(-1)[0], /已切回原基点/);
  errorAnswer = undefined;
  // Git graph: right-click a commit to move the current CR there.
  const graphMenu = manifest.contributes.menus['scm/historyItem/context'];
  assert.deepEqual(graphMenu.map(item => item.command), ['codeReview.fromCommit', 'codeReview.rebaseFromCommit']);
  assert.equal(graphMenu[1].when, graphMenu[0].when);
  assert.ok(manifest.contributes.menus.commandPalette.some(item => item.command === 'codeReview.rebaseFromCommit' && item.when === 'false'));
  const graph = { id: 'git', rootUri: mock.Uri.file(f.root) }, graphErrors = errors.length;
  mock.workspace.isTrusted = false;
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.oldBase });
  assert.match(errors.at(-1), /信任/); mock.workspace.isTrusted = true;
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: 'scm-graph-incoming-changes' });
  assert.match(errors.at(-1), /真实提交.*切换当前 CR 的基点到此提交/);
  await commands.get('codeReview.rebaseFromCommit')(undefined, undefined);
  assert.equal(errors.length, graphErrors + 3); assert.equal(app.service.view.session.base, f.newBase, 'rejected calls change nothing');
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.newBase }); assert.match(infos.at(-1)[0], /相同/);
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.oldBase }); await app.whenIdle();
  assert.equal(app.service.view.session.id, f.session.id); assert.equal(app.service.view.session.base, f.oldBase);
  assert.equal(app.service.view.session.label, 'Git 图形选中的提交'); assert.match(infos.at(-1)[0], /^已切换基点到 \w{8}：已审/);
  assert.deepEqual(infos.at(-1)[1], ['撤销切换']); assert.equal(warnings.length, 0, 'an ancestor of HEAD needs no confirmation');
  assert.ok(calls.some(call => call[0] === 'codeReview.files.focus'));
  answer = (_text, actions) => actions[0];
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.newBase }); await app.whenIdle(); await new Promise(resolve => setImmediate(resolve)); await app.whenIdle();
  assert.equal(app.service.view.session.base, f.oldBase, 'undo returned to the base before this switch'); assert.match(infos.at(-1)[0], /已切回原基点/);
  answer = undefined;
  // A branch switch in the terminal leaves the hidden tree stale; the graph entry reads the current branch's CR.
  await commands.get('codeReview.open')(node()); await app.whenIdle(); assert.equal(app.selected.session.id, f.session.id);
  f.git('switch', '-qc', 'later', f.newBase);
  const later = new ReviewService(await GitRepository.open(f.root), f.storage); await later.choose(f.oldBase, '指定提交');
  assert.equal(app.service.view.session.id, f.session.id, 'the tree has not refreshed');
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.oldBase }); await app.whenIdle();
  assert.match(infos.at(-1)[0], /相同/); assert.equal(app.service.view.session.id, later.view.session.id);
  assert.equal(app.selected, undefined, 'the file selected in the other CR is cleared');
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.newBase }); await app.whenIdle();
  assert.equal(app.service.view.session.id, later.view.session.id); assert.equal(app.service.view.session.base, f.newBase);
  assert.equal((await f.service.state.active(f.session.branch)).base, f.oldBase, 'the CR of the branch left behind is unchanged');
  // A read that fails before finding the new branch's CR reports that failure, not the CR of the branch left behind.
  f.git('switch', '-qc', 'no-review'); const sync = app.service.comments.sync;
  app.service.comments.sync = async () => { throw new Error('模拟评论读取失败'); };
  try { await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.oldBase }); await app.whenIdle(); }
  finally { app.service.comments.sync = sync; }
  assert.match(errors.at(-1), /模拟评论读取失败/); assert.equal((await later.state.active(later.view.session.branch)).base, f.newBase);
  f.git('switch', '-q', 'feature');
  // A commit the branch does not contain asks first: cancel, use the common ancestor, or keep the commit.
  f.git('switch', '-q', 'main'); await f.write('src/later.txt', 'later\n'); f.git('add', '-A'); f.git('commit', '-qm', 'more upstream');
  const ahead = f.git('rev-parse', 'HEAD'); f.git('switch', '-q', 'feature');
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: ahead }); await app.whenIdle();
  assert.equal(app.service.view.session.id, f.session.id); assert.equal(app.service.view.session.base, f.oldBase, 'cancel changes nothing');
  assert.match(warnings.at(-1)[0], /不在当前分支的历史中/); assert.equal(warnings.at(-1)[1].modal, true);
  assert.deepEqual(warnings.at(-1)[2], ['改用共同祖先 ' + f.newBase.slice(0, 8), '仍以此提交为基点']);
  // Without a common ancestor only the commit itself is offered.
  const orphan = f.git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated history');
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: orphan }); await app.whenIdle();
  assert.match(warnings.at(-1)[0], /无法确认所选提交 \w{8} 与当前分支的关系/); assert.match(warnings.at(-1)[1].detail, /共同祖先/); assert.doesNotMatch(warnings.at(-1)[1].detail, /Command failed|merge-base|--no-optional-locks/);
  assert.deepEqual(warnings.at(-1)[2], ['仍以此提交为基点']); assert.equal(app.service.view.session.base, f.oldBase);
  warn = actions => actions[0];
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: ahead }); await app.whenIdle();
  assert.equal(app.service.view.session.base, f.newBase); assert.equal(app.service.view.session.label, 'Git 图形选中提交与 HEAD 的共同祖先');
  warn = actions => actions.at(-1);
  await commands.get('codeReview.rebaseFromCommit')(graph, { id: ahead }); await app.whenIdle();
  assert.equal(app.service.view.session.base, ahead); assert.equal(app.service.view.session.label, 'Git 图形选中的提交');
  assert.equal(row({ service: app.service }, 'src/later.txt').status, 'pending', 'the commit\'s own change shows reversed');
  warn = undefined;
  // Another repository: it must be in the workspace and have a CR on its current branch; otherwise nothing changes.
  const other = await fixture(t, { 'second.txt': 'other repo\n' });
  await commands.get('codeReview.rebaseFromCommit')({ id: 'git', rootUri: mock.Uri.file(other.root) }, { id: other.base });
  assert.match(errors.at(-1), /不在当前工作区/);
  mock.workspace.workspaceFolders.push({ uri: mock.Uri.file(other.root) });
  await commands.get('codeReview.rebaseFromCommit')({ id: 'git', rootUri: { scheme: 'vscode-remote', fsPath: other.root } }, { id: other.base });
  assert.match(errors.at(-1), /还没有 CR/); assert.equal(app.service.repo.root, f.root); assert.equal(app.service.view.session.base, ahead);
  // A rejected switch in another repository leaves that repository on view with the reason; its CR is unchanged.
  const otherService = new ReviewService(await GitRepository.open(other.root), f.storage); await otherService.choose(other.base, '指定提交');
  const first = otherService.view.session.id;
  await other.write('second.txt', 'other repo, next\n'); other.git('commit', '-qam', 'next'); const next = other.git('rev-parse', 'HEAD');
  await otherService.choose(next, '另一轮'); await otherService.openReview(first);
  await commands.get('codeReview.rebaseFromCommit')({ id: 'git', rootUri: mock.Uri.file(other.root) }, { id: next }); await app.whenIdle();
  assert.match(errors.at(-1), /已有以该提交为基点的 CR（另一轮）/);
  assert.equal(app.service.repo.root, other.root); assert.equal(context.workspaceState.get('selectedRepository'), other.root);
  assert.deepEqual([app.service.view.session.id, app.service.view.session.base], [first, other.base]);
  assert.equal(other.git('branch', '--show-current'), 'feature', 'Git stays read-only');
  // Back in the first repository through a new service whose current base cannot be read: it can still move away.
  const scan = GitRepository.prototype.scan;
  GitRepository.prototype.scan = function (base, ...rest) {
    if (this.root === f.root && base === ahead) return Promise.reject(new Error('本次差异超过 80 MiB，请选择更近的基点'));
    return scan.call(this, base, ...rest);
  };
  try { await commands.get('codeReview.rebaseFromCommit')(graph, { id: f.newBase }); await app.whenIdle(); }
  finally { GitRepository.prototype.scan = scan; }
  assert.equal(app.service.repo.root, f.root); assert.equal(app.service.view.session.id, f.session.id);
  assert.equal(app.service.view.session.base, f.newBase); assert.equal(app.service.view.error, undefined);
  assert.match(infos.at(-1)[0], /^已切换基点到 /);
});
