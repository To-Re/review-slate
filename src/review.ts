import { CommentRepository, Notes } from './comments';
import { Anchor, locate } from './anchors';
import { CommitChoice, GitRepository } from './git';
import { absent, checkPath, hash, isCommit, isNotes, LegacyComparison, messageOf, Pair, pairId, recordId, ReviewBranch, ReviewedFile, ReviewFile, ReviewRecords, SCAN_LIMIT, Session, snapshotId } from './model';
import { sameChange } from './rebase';
import { ReviewState } from './state';

export interface ReviewView { session?: Session; branch?: ReviewBranch; sessions?: Session[]; purgePending?: string[]; baseCommit?: CommitChoice; files: ReviewFile[]; notes: Notes; error?: string }
export interface Selection { key: string; draftKey: string; legacyDraftKey?: string; session: Session; file: string; pair: Pair; target?: 'directory' }
export interface MarkRequest { session: string; files: { path: string; fingerprint: string; checked: boolean }[]; directory?: string }
export interface PurgedReview { session: Session; targets: { path: string; target: 'file' | 'directory' }[] }
/** The base switch was saved, but reading the CR under the new base failed. */
export class RebaseRefreshError extends Error {
  constructor(readonly base: string, readonly previous: { base: string; label: string }, cause: unknown) {
    super('已切换到新基点 ' + base.slice(0, 8) + '，但刷新失败：' + messageOf(cause), { cause });
  }
}
/** Counts after a base switch. Inherited files are included in reviewed. */
export interface RebaseResult { session: Session; previous: { base: string; label: string }; reviewed: number; inherited: number; changed: number; pending: number; comments: number; unplaced: number }
export class ReviewService {
  readonly state: ReviewState;
  readonly comments: CommentRepository;
  view: ReviewView = { files: [], notes: { comments: [], replies: new Map() } };
  private records: ReviewRecords = Object.create(null);
  private viewRevision = 0;
  /** sameChange results by reviewed record and current pair; both are content-addressed. */
  private readonly sameChanges = new Map<string, boolean>();
  constructor(readonly repo: GitRepository, storage: string) {
    this.state = new ReviewState(storage, repo.root); this.comments = new CommentRepository(repo.root);
  }
  async start(legacy?: LegacyComparison): Promise<void> {
    await this.state.resume(this.repo, legacy);
    await this.refresh();
  }
  async choose(base: string, label: string): Promise<void> {
    const branch = await this.repo.branch();
    const commit = await this.repo.resolve(base);
    await this.repo.scan(commit);
    if ((await this.repo.branch()).key !== branch.key) throw new Error('分支已改变，请重新选择基点');
    await this.state.select(commit, label, branch);
    await this.refresh();
  }
  async refresh(): Promise<void> {
    for (;;) {
      const revision = this.viewRevision;
      let read: { branch: ReviewBranch; session?: Session; sessions: Session[]; purgePending?: string[] } | undefined;
      try {
        const branch = await this.repo.branch(), session = await this.state.active(branch), sessions = await this.state.sessions();
        read = { branch, session, sessions };
        const purgePending = await this.state.pendingPurges();
        read.purgePending = purgePending;
        const notes = await this.comments.sync(session, sessions.filter(item => !purgePending.includes(item.id)), async () => {
          if ((await this.repo.branch()).key !== branch.key || JSON.stringify(await this.state.sessions()) !== JSON.stringify(sessions)) {
            throw new Error('分支或 CR 记录已改变，请刷新后继续');
          }
        });
        if (!session) {
          if (revision !== this.viewRevision) continue;
          this.records = Object.create(null); this.view = { branch, sessions, purgePending, files: [], notes };
          this.viewRevision++; return;
        }
        const records = await this.state.records(session);
        const files = await this.repo.scan(session.base, Object.keys(records));
        for (const file of files) {
          const record = Object.hasOwn(records, file.path) ? records[file.path] : undefined;
          if (!file.error && record) await this.judge(session, file, record);
        }
        const visible = new Set(files.map(file => file.path));
        const activePaths = new Set(notes.comments.filter(comment => comment.target !== 'directory').map(comment => comment.path));
        for (const comment of [...notes.comments, ...(notes.deleted || [])]) {
          if (comment.target === 'directory') continue;
          if (visible.has(comment.path)) continue;
          visible.add(comment.path);
          try {
            const pair = await this.repo.pair(session.base, comment.path);
            files.push({ path: comment.path, ...pair, fingerprint: pairId(pair), status: 'pending', commentOnly: true, deletedOnly: !activePaths.has(comment.path) });
          } catch (error) {
            files.push({ path: comment.path, left: absent(), right: absent(), fingerprint: '', status: 'pending', commentOnly: true, error: messageOf(error) });
          }
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        const baseCommit = await this.repo.commitInfo(session.base);
        await this.assertCurrent(session);
        // A targeted read published while this scan was running. Repeat the complete
        // refresh rather than overwrite it or present a mixture as a fresh full scan.
        if (revision !== this.viewRevision) continue;
        this.records = records;
        this.view = { session, branch, sessions, purgePending, baseCommit, files, notes };
        this.viewRevision++; return;
      } catch (error) {
        if (revision !== this.viewRevision) continue;
        const view: ReviewView = { ...this.view, files: [], error: messageOf(error) };
        if (read?.session) {
          // Name the CR whose read failed, so its base can still be switched (e.g. a diff over the
          // size limit). Comments and records of another CR must not be shown as this one's.
          if (read.session.id !== this.view.session?.id) { view.notes = { comments: [], replies: new Map(), deleted: [] }; this.records = Object.create(null); }
          if (read.session.base !== this.view.baseCommit?.oid) view.baseCommit = undefined;
          view.branch = read.branch; view.session = read.session; view.sessions = read.sessions;
          if (read.purgePending) view.purgePending = read.purgePending;
        }
        this.view = view;
        this.viewRevision++; throw error;
      }
    }
  }
  selection(file: string): Selection {
    const row = this.view.files.find(item => item.path === file), session = this.view.session;
    if (this.view.error || !row || row.error || !session) throw new Error(row?.error || '请先成功刷新并选择一个文件');
    return this.makeSelection(file, { left: row.left, right: row.right }, session);
  }
  directorySelection(file: string): Selection {
    checkPath(file);
    const session = this.view.session;
    const inTree = this.view.files.some(row => row.path.startsWith(file + '/')) ||
      [...this.view.notes.comments, ...(this.view.notes.deleted || [])].some(comment => comment.target === 'directory' && (comment.path === file || comment.path.startsWith(file + '/')));
    if (this.view.error || !session || isNotes(file) || !inTree) throw new Error('请从审阅树选择一个目录');
    return {
      file, session, target: 'directory', pair: { left: absent(), right: absent() },
      key: hash(this.repo.root + '\0' + session.id + '\0directory\0' + file),
      draftKey: hash(this.repo.root + '\0' + session.id + '\0directory\0' + file),
      legacyDraftKey: session.commentScopes?.length ? hash(this.repo.root + '\0directory\0' + file) : undefined
    };
  }
  private makeSelection(file: string, pair: Pair, session: Session): Selection {
    return {
      session, file, pair,
      key: hash(this.repo.root + '\0' + session.id + '\0' + file + '\0' + pairId(pair)),
      draftKey: hash(this.repo.root + '\0' + session.id + '\0' + file),
      legacyDraftKey: session.commentScopes?.length ? hash(this.repo.root + '\0' + file) : undefined
    };
  }
  async capture(file: string): Promise<Selection> {
    const session = this.view.session;
    if (this.view.error || !session) throw new Error('请先成功刷新并选择基点');
    await this.assertCurrent(session);
    const head = await this.repo.resolve('HEAD'), pair = await this.repo.pair(session.base, file);
    if (head !== await this.repo.resolve('HEAD')) throw new Error('读取时分支发生变化，请刷新');
    await this.assertCurrent(session);
    if (this.view.error || this.view.session?.id !== session.id) throw new Error('审阅视图已改变，请刷新后重新打开');
    return this.makeSelection(file, pair, session);
  }
  /** Refresh the clicked file from disk without claiming that the rest of the tree was rescanned. */
  async openFile(file: string, expectedSession?: string, current: () => boolean = () => true): Promise<Selection | undefined> {
    const previous = this.selection(file);
    if (expectedSession && expectedSession !== previous.session.id) throw new Error('CR 已改变，请从当前文件树重新打开 Diff');
    while (current()) {
      const revision = this.viewRevision;
      try {
        if (this.view.session?.id !== previous.session.id) throw new Error('CR 已改变，请从当前文件树重新打开 Diff');
        const selected = await this.capture(file);
        if (!current()) return;
        // A newer complete/targeted read won publication; this target must be read again.
        if (revision !== this.viewRevision) continue;
        const fingerprint = pairId(selected.pair);
        const record = Object.hasOwn(this.records, file) ? this.records[file] : undefined;
        const changed = snapshotId(selected.pair.left) !== snapshotId(selected.pair.right);
        const activeComment = this.view.notes.comments.some(comment => comment.target !== 'directory' && comment.path === file);
        const retained = activeComment || this.view.notes.deleted?.some(comment => comment.target !== 'directory' && comment.path === file);
        const size = this.view.files.reduce((total, row) => total + (row.path === file || row.commentOnly || row.error ? 0 : row.left.data.length + row.right.data.length), 0) +
          (changed ? selected.pair.left.data.length + selected.pair.right.data.length : 0);
        if (size > SCAN_LIMIT) throw new Error('本次差异超过 80 MiB，请选择更近的基点');
        const files = this.view.files.filter(row => row.path !== file);
        const row: ReviewFile = { path: file, ...selected.pair, fingerprint, commentOnly: !changed, deletedOnly: !changed && !activeComment, status: 'pending' };
        if (record && changed) await this.judge(selected.session, row, record);
        if (!current()) return;
        if (revision !== this.viewRevision) continue;
        if (changed || retained) files.push(row);
        this.view.files = files.sort((a, b) => a.path.localeCompare(b.path));
        this.viewRevision++; return selected;
      } catch (error) {
        if (!current()) return;
        if (revision !== this.viewRevision) continue;
        if (this.view.session?.id === previous.session.id) {
          this.view.files = this.view.files.map(row => row.path === file ? { ...row, error: messageOf(error) } : row);
          this.viewRevision++;
        }
        throw error;
      }
    }
  }
  async mark(request: MarkRequest, beforeWrite?: () => void): Promise<void> {
    await this.refresh();
    const session = this.view.session;
    if (!session || session.id !== request.session) throw new Error('基点已改变，请查看当前差异后再标记');
    if (request.directory !== undefined) {
      const under = (file: string): boolean => !request.directory || file.startsWith(request.directory + '/');
      const current = this.view.files.filter(file => !file.commentOnly && under(file.path)).map(file => file.path).sort();
      const displayed = request.files.map(file => file.path).sort();
      if (JSON.stringify(current) !== JSON.stringify(displayed)) throw new Error('目录文件列表已变化，请先检查新增或删除的文件');
    }
    const updates: { path: string; pair?: Pair }[] = [];
    for (const requested of request.files) {
      const file = this.view.files.find(item => item.path === requested.path);
      if (requested.checked && (!file || file.error || file.commentOnly || file.fingerprint !== requested.fingerprint)) {
        throw new Error(requested.path + ' 已变化或读取失败，请查看最新 Diff');
      }
      updates.push({ path: requested.path, pair: requested.checked ? file : undefined });
    }
    beforeWrite?.();
    await this.assertCurrent(session);
    await this.state.record(session, updates, async () => { await this.assertCurrent(session); beforeWrite?.(); });
    await this.refresh();
  }
  async previous(file: string): Promise<Pair | undefined> {
    const session = this.view.session, record = Object.hasOwn(this.records, file) ? this.records[file] : undefined;
    if (!session || !record) return undefined;
    return { left: await this.state.snapshot(session, record.left), right: await this.state.snapshot(session, record.right) };
  }
  async add(selection: Selection, body: string, anchor?: Anchor, requestId?: string): Promise<void> {
    await this.assertCurrent(selection.session);
    await this.comments.add(selection.session, selection.file, selection.pair, body, anchor, requestId, selection.target || 'file', () => this.assertCurrent(selection.session));
    await this.refresh();
  }
  async assertCurrent(session: Session): Promise<void> {
    const branch = await this.repo.branch(), active = await this.state.active(branch);
    if (branch.key !== session.branch?.key || active?.id !== session.id) throw new Error('分支或 CR 已改变，草稿已保留，请重新选择审阅对象');
    // Pages captured before a base switch show the old base; they must not write to the switched CR.
    if (active.base !== session.base) throw new Error('这条 CR 的基点已切换，草稿已保留，请从变更文件重新打开');
  }
  /**
   * A recorded file whose base side differs from the reviewed pair can only come from a base switch.
   * It stays reviewed when its own change is the one that was reviewed; otherwise it needs a re-review.
   */
  private async judge(session: Session, file: ReviewFile, record: ReviewedFile): Promise<void> {
    file.status = file.fingerprint === recordId(record) ? 'reviewed' : 'changed';
    file.rebased = file.inherited = undefined;
    if (file.status === 'reviewed' || record.left.hash === snapshotId(file.left)) return;
    file.rebased = true;
    const key = recordId(record) + ':' + file.fingerprint;
    let same = this.sameChanges.get(key);
    if (same === undefined) {
      // Each comparison is bounded but synchronous; let the extension host run between files.
      await new Promise<void>(resolve => setImmediate(resolve));
      same = sameChange({ left: await this.state.snapshot(session, record.left), right: await this.state.snapshot(session, record.right) }, file);
      if (this.sameChanges.size >= 4096) this.sameChanges.clear();
      this.sameChanges.set(key, same);
    }
    if (same) { file.status = 'reviewed'; file.inherited = true; }
  }
  /**
   * Moves the current CR to another base, keeping its ID, reviewed records and comments.
   * The new base is scanned before anything is saved; the switch itself is one catalog replacement.
   */
  async rebase(base: string, label: string, expected: { session: string; base: string }): Promise<RebaseResult> {
    // Checked against storage rather than the view: a failed read of the old base must not block leaving it.
    const branch = await this.repo.branch(), session = await this.state.active(branch);
    if (!session || session.id !== expected.session || session.base !== expected.base) throw new Error('CR 或基点已改变，请刷新后重新切换；如果已切换 Git 分支，请先切回这条 CR 所属的分支');
    const commit = await this.repo.resolve(base);
    if (!isCommit(commit)) throw new Error('请先选择一个有效提交');
    if (commit === session.base) throw new Error('新基点与当前基点相同，未切换');
    await this.repo.scan(commit, Object.keys(await this.state.records(session)));
    if ((await this.repo.branch()).key !== branch.key) throw new Error('分支已改变，请重新选择基点');
    await this.assertCurrent(session);
    await this.state.rebase(session.id, commit, label, branch, session.base);
    try { await this.refresh(); }
    catch (error) { throw new RebaseRefreshError(commit, { base: session.base, label: session.label }, error); }
    const current = this.view.session;
    if (!current || current.id !== session.id) throw new RebaseRefreshError(commit, { base: session.base, label: session.label }, new Error('分支或当前 CR 已改变，请刷新'));
    const files = this.view.files.filter(file => !file.commentOnly && !file.error);
    const unplaced = this.view.notes.comments.filter(comment => {
      if (!comment.anchor) return false;
      const row = this.view.files.find(file => file.path === comment.path);
      return ['changed', 'unavailable'].includes(locate(comment.anchor, row && !row.error ? row : undefined).kind);
    }).length;
    return {
      session: current, previous: { base: session.base, label: session.label },
      reviewed: files.filter(file => file.status === 'reviewed').length, inherited: files.filter(file => file.inherited).length,
      changed: files.filter(file => file.status === 'changed').length, pending: files.filter(file => file.status === 'pending').length,
      comments: this.view.notes.comments.length, unplaced
    };
  }
  async openReview(id: string): Promise<void> {
    await this.state.open(id, await this.repo.branch());
    await this.refresh();
  }
  async deleteReview(id: string, deleted: boolean): Promise<void> {
    await this.state.setDeleted(id, deleted);
    await this.refresh();
  }
  async purgeReview(id: string): Promise<PurgedReview> {
    const session = (await this.state.sessions()).find(item => item.id === id);
    if (!session) throw new Error('CR 不存在，请刷新');
    const scopes = new Set([id, ...(session.commentScopes || [])]), targets = new Map<string, PurgedReview['targets'][number]>();
    const add = (file: string, target: 'file' | 'directory' = 'file'): void => { targets.set(target + ':' + file, { path: file, target }); };
    if (!await this.state.isPurged(id)) {
      // Draft cleanup is best effort; broken snapshots must not prevent deleting their explicitly selected CR.
      try { for (const file of Object.keys(await this.state.records(session))) add(file); } catch { /* The scoped purge still validates every owned directory. */ }
    }
    try {
      const notes = await this.comments.load();
      for (const comment of [...notes.comments, ...(notes.deleted || [])]) if (scopes.has(comment.scope)) add(comment.path, comment.target);
    } catch { /* Optional draft targets must not make malformed replies undeletable; purge validates comment ownership itself. */ }
    if (this.view.session?.id === id) for (const file of this.view.files) add(file.path);
    await this.state.purge(id, session => this.comments.purge(session), session => this.comments.invalidateReview(session));
    await this.refresh();
    return { session, targets: [...targets.values()] };
  }
}
