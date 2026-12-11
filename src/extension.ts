import * as vscode from 'vscode';
import * as path from 'node:path';
import { Anchor, anchorFor, locate } from './anchors';
import { baselineOptions, rebaseOptions } from './baselines';
import { pickCommit } from './commit-picker';
import { noteStatus, replyMatches, sameTarget } from './comments';
import { GitRepository } from './git';
import { handoffText } from './handoff';
import { HistoryNode, RepositoryReviews, ReviewHistory } from './history';
import { decode, DefaultBase, hash, isCommit, isNotes, LegacyComparison, messageOf, Pair, Snapshot, snapshotId, snapshotText } from './model';
import { CommentPanel, PanelMessage } from './panel';
import { replay, textLines } from './rebase';
import { RebaseRefreshError, RebaseResult, ReviewService, Selection } from './review';
import { ReviewSettings, SettingNode } from './settings';
import { ReviewState } from './state';
import { filesIn, markRequest, ReviewTree, treeFilter, TreeFilter, treeFilterLabels, TreeNode } from './tree';

interface DocumentData { selection: Selection; side: 'left' | 'right'; text: string; full: boolean; root: string; live?: boolean }
type CurrentNavigation = () => boolean;
interface PanelContext {
  service?: ReviewService; selected?: Selection; anchor?: Anchor; overview?: string;
  session?: Selection['session']; current: CurrentNavigation;
}

export class ReviewExtension implements vscode.Disposable {
  service?: ReviewService;
  readonly tree = new ReviewTree();
  readonly history = new ReviewHistory();
  readonly settings = new ReviewSettings();
  readonly settingsView: vscode.TreeView<SettingNode>;
  readonly historyView: vscode.TreeView<HistoryNode>;
  readonly panel: CommentPanel;
  readonly view: vscode.TreeView<TreeNode>;
  private readonly listeners: vscode.Disposable[] = [];
  private readonly documents = new Map<string, DocumentData>();
  private readonly documentChanged = new vscode.EventEmitter<vscode.Uri>();
  private selected?: Selection;
  private overview?: string;
  private anchor?: Anchor;
  private renderedDirty = '';
  private tail: Promise<void> = Promise.resolve();
  private filterTail: Promise<void> = Promise.resolve();
  private filter: TreeFilter;
  private pending = 0;
  private queuedRefresh?: { promise: Promise<void>; notify: boolean };
  private navigation = 0;
  private readonly openings = new Set<Promise<void>>();
  private readonly openingDiffs = new Map<string, number>();
  private disposed = false;
  private activeTab?: vscode.Tab;
  private activeTabInput?: unknown;
  private activeTabGroup?: vscode.TabGroup;
  /** Git repositories found in the workspace at the last repository scan. */
  private repositoryHandles = new Map<string, GitRepository>();
  private repositoryRoots: string[] = [];
  /** Saved CRs of the non-current repositories; read in the background, never written. */
  private readonly otherReviews = new Map<string, RepositoryReviews>();
  private reviewsLoading?: Promise<void>;
  private reviewsQueued = false;
  private reviewsReadAt = 0;
  private readonly remembered = new Map<string, number>();
  private rememberCount = 0;
  private repositoryScanQueued = false;
  private watchingGit = false;
  private readonly timer: ReturnType<typeof setInterval>;
  readonly ready: Promise<void>;
  constructor(private readonly context: vscode.ExtensionContext) {
    this.filter = treeFilter(context.workspaceState.get('treeFilter'));
    this.panel = new CommentPanel(context.extensionPath, message => {
      this.navigation++;
      const captured = this.panelContext();
      void this.enqueue(async () => {
        try { await this.panelAction(message, captured); this.panel.acknowledge(message.requestId); }
        catch (error) { this.panel.acknowledge(message.requestId, messageOf(error)); throw error; }
      });
    });
    this.view = vscode.window.createTreeView('codeReview.files', { treeDataProvider: this.tree, manageCheckboxStateManually: true, showCollapseAll: false });
    this.historyView = vscode.window.createTreeView('codeReview.reviews', { treeDataProvider: this.history });
    this.settingsView = vscode.window.createTreeView('codeReview.settings', { treeDataProvider: this.settings });
    this.listeners.push(this.view, this.tree, this.panel, this.historyView, this.history, this.settingsView, this.settings, this.documentChanged,
      vscode.window.registerFileDecorationProvider(this.tree),
      vscode.window.registerWebviewViewProvider('codeReview.comments', this.panel),
      vscode.workspace.registerTextDocumentContentProvider('code-review', {
        onDidChange: this.documentChanged.event,
        provideTextDocumentContent: uri => {
          const entry = this.documents.get(uri.toString());
          if (!entry) throw new Error('请从 ReviewSlate 文件树重新打开 Diff');
          return entry.text;
        }
      }));
    const commands: Record<string, (node: TreeNode | undefined, current: CurrentNavigation, allowBatch: boolean) => Promise<void>> = {
      configure: () => this.configure(), defaultBase: () => this.configure(true), repository: () => this.selectRepository(true),
      newReview: () => this.configure(false, true), rebase: () => this.rebase(),
      newFromCommit: () => this.newFromCommit(),
      copyBase: node => this.copyBase(node),
      expandAll: () => this.tree.expandAll(this.view),
      collapseAll: async () => { await vscode.commands.executeCommand('workbench.actions.treeView.codeReview.files.collapseAll'); },
      refresh: () => this.refresh(), open: (node, current) => this.open(node, false, current), comment: (node, current) => this.open(node, false, current),
      commentDirectory: (node, current) => this.openDirectory(node, current),
      since: (node, current) => this.open(node, true, current),
      mark: (node, _current, allowBatch) => this.mark(node, true, allowBatch), unmark: (node, _current, allowBatch) => this.mark(node, false, allowBatch),
      commentSelection: (_node, current) => this.selectCode(current), handoff: () => this.handoff(), pending: (_node, current) => this.showPending(current)
    };
    for (const [name, handler] of Object.entries(commands)) {
      this.listeners.push(vscode.commands.registerCommand('codeReview.' + name, (node?: TreeNode) => {
        if ((name === 'open' || name === 'comment') && node?.path && node.kind !== 'folder') return this.openImmediate(node);
        if (name === 'refresh') return this.requestRefresh(true).then(() => this.loadOtherReviews(true));
        this.navigation++;
        const current = this.navigationGuard(), allowBatch = this.filter === 'all';
        return this.enqueue(() => handler(node, current, allowBatch));
      }));
    }
    for (const [name, action] of Object.entries({ filter: () => this.chooseTreeFilter(), clearFilter: () => this.setTreeFilter('all') })) {
      this.listeners.push(vscode.commands.registerCommand('codeReview.' + name, () => action().catch(error => {
        void vscode.window.showErrorMessage('ReviewSlate：' + messageOf(error));
      })));
    }
    this.listeners.push(vscode.commands.registerCommand('codeReview.fromCommit', (sourceControl: unknown, commit: unknown) =>
      { this.navigation++; return this.enqueue(() => this.fromCommit(sourceControl, commit)); }));
    this.listeners.push(vscode.commands.registerCommand('codeReview.rebaseFromCommit', (sourceControl: unknown, commit: unknown) =>
      { this.navigation++; return this.enqueue(() => this.rebaseFromCommit(sourceControl, commit)); }));
    for (const action of ['openReview', 'deleteReview', 'restoreReview', 'purgeReview'] as const) {
      this.listeners.push(vscode.commands.registerCommand('codeReview.' + action, (node?: HistoryNode) => { this.navigation++; return this.enqueue(async () => {
        if (action === 'openReview' && node?.review && node.root && node.root !== this.service?.repo.root) {
          await this.openInRepository(node.root, node.review.id); return;
        }
        if (!this.service || !node?.review) throw new Error('请先选择一条审阅记录');
        if (node.root && node.root !== this.service.repo.root) throw new Error('当前仓库已切换，请从审阅记录重新选择');
        if (action === 'purgeReview') { await this.purgeReview(node); return; }
        if (action === 'openReview') await this.service.openReview(node.review.id);
        else await this.service.deleteReview(node.review.id, action === 'deleteReview');
        await this.refresh();
        if (action === 'deleteReview') void vscode.window.showInformationMessage('已归档这条 CR，可在审阅记录的「已归档」中恢复。');
      }); }));
    }
    this.listeners.push(vscode.commands.registerCommand('codeReview.switchRepository', (node?: HistoryNode) => { this.navigation++; return this.enqueue(async () => {
      const root = node?.repository?.root;
      if (!root) throw new Error('请在审阅记录中选择一个仓库');
      if (root !== this.service?.repo.root) await this.selectRepository(false, root);
    }); }));
    const folders = vscode.workspace.onDidChangeWorkspaceFolders?.(() => this.requestRepositoryScan());
    if (folders) this.listeners.push(folders);
    this.listeners.push(this.view.onDidChangeCheckboxState(event => {
      const allowBatch = this.filter === 'all';
      void this.enqueue(async () => {
        const folders = event.items.filter(([node]) => node.kind === 'folder');
        const items = event.items.filter(([node]) => !folders.some(([folder]) => node !== folder && node.path?.startsWith((folder.path || '') + '/')));
        for (const [node, state] of items) await this.mark(node, state === vscode.TreeItemCheckboxState.Checked, allowBatch);
      });
    }));
    this.listeners.push(this.view.onDidChangeVisibility(event => { if (event.visible && !this.pending) void this.requestRefresh(); }));
    this.listeners.push(this.historyView.onDidChangeVisibility(event => {
      if (!event.visible) return;
      this.loadOtherReviews(true);
      if (!this.pending) void this.requestRefresh();
    }));
    this.listeners.push(vscode.workspace.onDidSaveTextDocument(() => { if (this.service) void this.requestRefresh(); }));
    this.listeners.push(vscode.workspace.onDidChangeTextDocument(() => {
      if (JSON.stringify([...this.dirtyFiles()].sort()) !== this.renderedDirty) this.render();
    }));
    this.listeners.push(vscode.workspace.onDidCloseTextDocument(document => this.documents.delete(document.uri.toString())));
    this.listeners.push(vscode.window.onDidChangeActiveTextEditor(editor => this.activeEditorChanged(editor)));
    const tabs = vscode.window.tabGroups;
    if (tabs) this.listeners.push(
      tabs.onDidChangeTabs(() => this.activeTabChanged()),
      tabs.onDidChangeTabGroups(() => this.activeTabChanged())
    );
    this.timer = setInterval(() => {
      if (!this.pending && (this.view.visible || this.historyView.visible) && this.service) void this.requestRefresh();
    }, 5000);
    this.ready = this.enqueue(() => this.selectRepository(false), false);
  }
  async whenIdle(): Promise<void> {
    let tail: Promise<void>, filterTail: Promise<void>, reviews: Promise<void> | undefined;
    do { tail = this.tail; filterTail = this.filterTail; reviews = this.reviewsLoading; await Promise.all([tail, filterTail, reviews, ...this.openings]); }
    while (tail !== this.tail || filterTail !== this.filterTail || this.openings.size || this.reviewsLoading);
  }
  private async chooseTreeFilter(): Promise<void> {
    const choice = await vscode.window.showQuickPick((['all', 'unreviewed', 'comments'] as const).map(filter => ({
      label: treeFilterLabels[filter], description: this.filter === filter ? '当前' : undefined, filter
    })), { title: '筛选变更文件', placeHolder: '仅筛选已加载的文件树，进度与评论数仍统计全部范围' });
    if (choice) await this.setTreeFilter(choice.filter);
  }
  private setTreeFilter(filter: TreeFilter, current: CurrentNavigation = () => true): Promise<boolean> {
    // Preference writes are ordered separately from Git work and do not invalidate navigation.
    const task = this.filterTail.then(async () => {
      if (this.disposed || !current() || this.filter === filter) return false;
      const previous = this.filter;
      await this.context.workspaceState.update('treeFilter', filter);
      if (!current()) {
        // A newer navigation superseded an automatic reveal while persistence was
        // pending. Restore its preference before any later manual filter is applied.
        await this.context.workspaceState.update('treeFilter', previous);
        return false;
      }
      if (this.disposed) return false;
      this.filter = filter; this.render(); return true;
    });
    this.filterTail = task.then(() => {}, () => {});
    return task;
  }
  private async visibleCommentTarget(file: string, target: 'directory' | undefined, service: ReviewService, session: string, current: CurrentNavigation): Promise<TreeNode | undefined> {
    const valid = (): boolean => current() && service === this.service && service.view.session?.id === session;
    if (!valid()) return;
    this.render();
    if (!this.tree.findTarget(file, target) && this.filter !== 'all' && this.tree.findTarget(file, target, true)) {
      const cleared = await this.setTreeFilter('all', () => valid() && this.filter !== 'all' &&
        !this.tree.findTarget(file, target) && !!this.tree.findTarget(file, target, true));
      if (!valid()) return;
      if (cleared) void vscode.window.showInformationMessage('已显示全部，以定位评论对象');
    }
    return this.tree.findTarget(file, target);
  }
  private navigationGuard(): CurrentNavigation {
    const navigation = this.navigation;
    return () => !this.disposed && navigation === this.navigation;
  }
  private panelContext(): PanelContext {
    return { service: this.service, selected: this.selected, anchor: this.anchor, overview: this.overview,
      session: this.service?.view.session, current: this.navigationGuard() };
  }
  private openImmediate(node: TreeNode): Promise<void> {
    const navigation = ++this.navigation, service = this.service, session = service?.view.session?.id;
    const current = (): boolean => !this.disposed && navigation === this.navigation && service === this.service && session === service?.view.session?.id;
    const task = this.open(node, false, current).then(() => { if (current()) this.render(); }).catch(error => {
      if (!current()) return;
      const text = messageOf(error); this.render(text);
      void vscode.window.showErrorMessage('ReviewSlate：' + text);
    }).finally(() => { this.openings.delete(task); });
    this.openings.add(task);
    return task;
  }
  private requestRefresh(notify = false): Promise<void> {
    if (this.queuedRefresh) {
      this.queuedRefresh.notify ||= notify;
      return this.queuedRefresh.promise;
    }
    const request = { promise: Promise.resolve(), notify };
    this.queuedRefresh = request;
    request.promise = this.enqueue(async () => {
      // A save during this scan needs one following scan; saves before it starts share this one.
      this.queuedRefresh = undefined;
      await this.refresh();
    }, () => request.notify);
    return request.promise;
  }
  private enqueue(action: () => Promise<void>, notify: boolean | (() => boolean) = true): Promise<void> {
    this.pending++;
    const task = this.tail.then(async () => {
      if (this.disposed) return;
      try { await action(); this.render(); }
      catch (error) {
        const text = messageOf(error);
        this.render(text);
        if (typeof notify === 'function' ? notify() : notify) void vscode.window.showErrorMessage('ReviewSlate：' + text);
      }
    }).finally(() => { this.pending--; });
    this.tail = task.catch(() => {});
    return task;
  }
  private async repositories(): Promise<GitRepository[]> {
    const folders = new Set((vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath));
    const builtIn = vscode.extensions.getExtension('vscode.git');
    if (builtIn) {
      try {
        const api = (await builtIn.activate()).getAPI(1);
        for (const repository of api.repositories || []) folders.add(repository.rootUri.fsPath);
        if (!this.watchingGit && !this.disposed && api.onDidOpenRepository && api.onDidCloseRepository) {
          // The Git extension can discover nested repositories after activation.
          this.watchingGit = true;
          this.listeners.push(api.onDidOpenRepository(() => this.requestRepositoryScan()), api.onDidCloseRepository(() => this.requestRepositoryScan()));
        }
      } catch { /* workspace-folder discovery remains available */ }
    }
    const result = new Map<string, GitRepository>();
    for (const folder of folders) {
      try { const repo = await GitRepository.open(folder); result.set(repo.root, repo); }
      catch { /* an editor workspace folder can be outside Git */ }
    }
    const changed = JSON.stringify([...result.keys()].sort()) !== JSON.stringify([...this.repositoryRoots].sort());
    this.repositoryHandles = result; this.repositoryRoots = [...result.keys()];
    for (const root of this.otherReviews.keys()) if (!result.has(root)) this.otherReviews.delete(root);
    // Before the first repository is selected, selectRepository reads the others itself.
    if (changed && this.service) this.loadOtherReviews(true);
    return [...result.values()];
  }
  private requestRepositoryScan(): void {
    if (this.repositoryScanQueued || this.disposed) return;
    this.repositoryScanQueued = true;
    void this.enqueue(async () => {
      this.repositoryScanQueued = false;
      const roots = (await this.repositories()).map(repo => repo.root);
      if (!this.service || !roots.includes(this.service.repo.root)) await this.selectRepository(false);
    }, false);
  }
  /** Keep the previous repository's list visible while the background reader catches up. */
  private remember(service?: ReviewService): void {
    if (!service || service.view.error || !service.view.branch) return;
    const { view } = service, pending = view.purgePending || [];
    this.otherReviews.set(service.repo.root, { root: service.repo.root, branch: view.branch, active: view.session?.id,
      sessions: (view.sessions || []).filter(session => !session.deletedAt && !pending.includes(session.id)) });
    this.remembered.set(service.repo.root, ++this.rememberCount);
  }
  private async adopt(service: ReviewService): Promise<void> {
    if (this.service && this.service !== service && this.service.repo.root !== service.repo.root) this.remember(this.service);
    this.service = service; this.selected = undefined; this.anchor = undefined;
    await this.refreshSettings();
    await this.context.workspaceState.update('selectedRepository', service.repo.root);
    this.loadOtherReviews(true);
  }
  /**
   * Reads the other repositories' saved CRs outside the command queue. Periodic refreshes only read
   * for a visible history list and at most every 15 seconds; switches and explicit refreshes read at once.
   */
  private loadOtherReviews(force = false): void {
    if (this.disposed) return;
    if (this.repositoryRoots.length < 2) {
      if (this.otherReviews.size) { this.otherReviews.clear(); this.renderHistory(); }
      return;
    }
    if (!force && (!this.historyView.visible || Date.now() - this.reviewsReadAt < 15000)) return;
    if (this.reviewsLoading) { this.reviewsQueued = true; return; }
    this.reviewsLoading = (async () => {
      await undefined; // The handle is published before the loop can finish.
      try {
        do {
          this.reviewsQueued = false;
          const skipped = this.service?.repo.root, read = new Map<string, RepositoryReviews>();
          for (const root of this.repositoryRoots) {
            if (root === skipped || this.disposed) continue;
            const version = this.remembered.get(root), summary = await this.readRepositoryReviews(root);
            // A switch that remembered fresher data during this read wins over it.
            if (this.remembered.get(root) === version) read.set(root, summary);
          }
          if (this.disposed) return;
          this.reviewsReadAt = Date.now();
          let changed = false;
          for (const [root, summary] of read) {
            if (!this.repositoryRoots.includes(root) || root === this.service?.repo.root) continue;
            if (JSON.stringify(this.otherReviews.get(root)) !== JSON.stringify(summary)) { this.otherReviews.set(root, summary); changed = true; }
          }
          if (changed) this.renderHistory();
        } while (this.reviewsQueued && !this.disposed);
      } catch { /* Each repository reports its own read failure. */ }
      finally { this.reviewsLoading = undefined; }
    })();
  }
  private async readRepositoryReviews(root: string, retry = true): Promise<RepositoryReviews> {
    try {
      const repo = this.repositoryHandles.get(root) || await GitRepository.open(root);
      const listing = await new ReviewState(this.context.globalStorageUri.fsPath, repo.root).listing();
      const sessions = listing.sessions.filter(session => !session.deletedAt && !listing.purgePending.includes(session.id));
      if (!sessions.length) return { root, sessions };
      const branch = await repo.branch();
      return { root, branch, active: listing.activeByBranch[branch.key], sessions };
    } catch (error) {
      // An atomic catalog replacement can fail one read; a persistent fault fails again and is shown.
      return retry && !this.disposed ? this.readRepositoryReviews(root, false) : { root, sessions: [], error: messageOf(error) };
    }
  }
  private async openInRepository(root: string, id: string): Promise<void> {
    const repo = this.repositoryHandles.get(root) || (await this.repositories()).find(item => item.root === root);
    if (!repo) throw new Error('该仓库已不在当前工作区，请刷新审阅记录');
    const named = (error: unknown): Error => new Error(path.basename(root) + '：' + messageOf(error));
    const service = new ReviewService(repo, this.context.globalStorageUri.fsPath);
    try {
      // Check the clicked CR's ID, archive state and branch before scanning anything there.
      await service.state.resume(repo, this.context.globalState.get<LegacyComparison>('comparison:' + hash(root)));
      await service.state.open(id, await repo.branch());
    } catch (error) { throw named(error); }
    try { await service.refresh(); }
    catch (error) {
      // The CR is already active in that repository; show it with its read error, as selectRepository does.
      await this.adopt(service).catch(() => { /* the read error below is the one to report */ });
      throw named(error);
    }
    await this.adopt(service);
  }
  private async selectRepository(prompt: boolean, root?: string): Promise<void> {
    const repositories = await this.repositories();
    if (!repositories.length) {
      this.service = undefined; this.selected = undefined; this.anchor = undefined;
      this.view.message = '请打开包含提交的 Git 仓库'; return;
    }
    const last = this.context.workspaceState.get<string>('selectedRepository');
    const requested = root ? repositories.find(repo => repo.root === root) : undefined;
    if (root && !requested) throw new Error('该仓库已不在当前工作区，请刷新审阅记录');
    const selected = requested ? { repo: requested } :
      prompt ? await vscode.window.showQuickPick(repositories.map(repo => ({ label: path.basename(repo.root), description: repo.root, repo })), { title: '选择仓库' }) :
        { repo: repositories.find(repo => repo.root === last) || repositories[0] };
    if (!selected) return;
    if (this.service && this.service.repo.root !== selected.repo.root) this.remember(this.service);
    this.service = new ReviewService(selected.repo, this.context.globalStorageUri.fsPath);
    this.settings.render(selected.repo.root, '读取中…');
    this.selected = undefined; this.anchor = undefined;
    await this.context.workspaceState.update('selectedRepository', selected.repo.root);
    try {
      await this.service.start(this.context.globalState.get<LegacyComparison>('comparison:' + hash(selected.repo.root)));
      await this.refreshSettings();
    } catch (error) {
      this.settings.render(selected.repo.root, '读取失败');
      this.service.view.error = messageOf(error); throw error;
    } finally { this.loadOtherReviews(true); }
  }
  private async refresh(): Promise<void> {
    if (!this.service) { await this.selectRepository(false); return; }
    const navigation = this.navigation, service = this.service;
    await service.refresh();
    this.loadOtherReviews();
    await this.refreshSettings();
    // A file opened while the scan was running owns its freshly read selection.
    if (navigation !== this.navigation || service !== this.service) return;
    if (this.selected?.session.id !== service.view.session?.id || this.selected?.session.base !== service.view.session?.base) { this.selected = undefined; this.anchor = undefined; }
    const selected = this.selected;
    if (selected && !this.anchor && selected.target !== 'directory') {
      const row = service.view.files.find(file => file.path === selected.file);
      if (!row?.error) {
        const captured = row ? service.selection(row.path) : await service.capture(selected.file);
        if (navigation === this.navigation && service === this.service && selected === this.selected && !this.anchor) this.selected = captured;
      }
    }
  }
  private entryFor(uri: vscode.Uri): DocumentData | undefined {
    let entry = this.documents.get(uri.toString());
    const input = vscode.window.tabGroups?.activeTabGroup.activeTab?.input;
    if (input && input instanceof vscode.TabInputTextDiff) {
      const original = this.documents.get(input.original.toString());
      if (!original) return;
      if (uri.toString() === input.original.toString()) entry = original;
      else if (uri.toString() === input.modified.toString() && entry) {
        // Editable right panes share a file URI across reviews. The tab's
        // immutable original URI determines which review the user is seeing.
        entry = { ...entry, selection: original.selection, root: original.root, full: original.full && entry.full };
      } else return;
    }
    const session = this.service?.view.session;
    // A Diff opened before a base switch belongs to the same CR ID but shows the old base.
    return entry?.root === this.service?.repo.root && entry?.selection.session.id === session?.id && entry?.selection.session.base === session?.base ? entry : undefined;
  }
  private activeTabChanged(): void {
    const group = vscode.window.tabGroups?.activeTabGroup, tab = group?.activeTab;
    // Pin/dirty/preview changes do not navigate away from a comment draft or
    // the pending overview. Only an actual tab or group switch changes scope.
    if (tab === this.activeTab && tab?.input === this.activeTabInput && group === this.activeTabGroup) return;
    this.activeEditorChanged(vscode.window.activeTextEditor);
  }
  private activeEditorChanged(editor: vscode.TextEditor | undefined): void {
    const tabs = vscode.window.tabGroups, group = tabs?.activeTabGroup, tab = group?.activeTab;
    if (tabs && !tab && this.openingDiffs.size) {
      // Replacing a preview can briefly remove its tab while activeTextEditor
      // still names the old file. Wait for a real tab instead of treating this
      // intermediate host state as a new navigation or a comment target.
      void vscode.commands.executeCommand('setContext', 'codeReview.commentable', false);
      return;
    }
    const changed = !tabs || group !== this.activeTabGroup || tab !== this.activeTab || tab?.input !== this.activeTabInput;
    this.activeTabGroup = group; this.activeTab = tab; this.activeTabInput = tab?.input;
    const focused = editor && this.entryFor(editor.document.uri);
    if (!changed) {
      // Editor focus/side notifications can still refer to the previous Diff while
      // vscode.diff opens the next tab. They are not a new navigation intent.
      void vscode.commands.executeCommand('setContext', 'codeReview.commentable', !!focused?.full);
      return;
    }
    const input = this.activeTabInput;
    const opening = input && input instanceof vscode.TabInputTextDiff ? this.openingDiffs.get(input.original.toString()) : undefined;
    if (opening === undefined) this.navigation++;
    else if (opening !== this.navigation) return;
    // Tab and editor events are delivered separately. The immutable original URI
    // identifies the new tab even if activeTextEditor still describes the old one.
    const entry = focused || (input && input instanceof vscode.TabInputTextDiff ? this.entryFor(input.original) : undefined);
    void vscode.commands.executeCommand('setContext', 'codeReview.commentable', !!entry?.full);
    if (entry) {
      // The original is a snapshot even when this tab has an editable right side.
      // Resolve that side through the same original-URI scope check, independently
      // of which editor notification arrived first. Read-only tabs keep their pair.
      const working = input && input instanceof vscode.TabInputTextDiff ? this.entryFor(input.modified) : entry;
      const selection = working?.live && working.full && this.service && !this.service.view.error &&
        this.service.view.files.some(file => file.path === entry.selection.file && !file.error) ?
        this.service.selection(entry.selection.file) : entry.selection;
      if (this.selected?.key !== selection.key) this.anchor = undefined;
      this.selected = selection; this.overview = undefined; this.renderPanel();
    } else if (input && input instanceof vscode.TabInputTextDiff) {
      this.selected = undefined; this.anchor = undefined; this.overview = undefined;
      this.renderPanel(this.documents.has(input.original.toString()) ? '此 Diff 不属于当前审阅，请从变更文件重新打开。' : undefined);
    }
  }
  private dirtyFiles(): Set<string> {
    const result = new Set<string>(), root = this.service?.repo.root;
    if (!root) return result;
    for (const document of vscode.workspace.textDocuments) {
      if (!document.isDirty || !['file', 'vscode-remote'].includes(document.uri.scheme)) continue;
      const relative = path.relative(root, document.uri.fsPath).split(path.sep).join('/');
      if (relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative) && !isNotes(relative)) result.add(relative);
    }
    return result;
  }
  private async refreshSettings(): Promise<void> {
    const service = this.service;
    if (!service) { this.settings.render(); return; }
    try {
      const saved = await service.state.defaultBase(), references = await service.repo.mainReferences();
      const preferred = baselineOptions(references, saved).find(item => item.source);
      this.settings.render(service.repo.root, preferred ? (saved ? '' : '自动 · ') + preferred.label : '选择提交…');
    } catch (error) {
      this.settings.render(service.repo.root, '读取失败');
      throw error;
    }
  }
  private async configure(setDefault = false, newReview = false): Promise<void> {
    if (!this.service) await this.selectRepository(false);
    const service = this.service;
    if (!service) return;
    const references = await service.repo.mainReferences(), saved = await service.state.defaultBase();
    const choice = await vscode.window.showQuickPick(baselineOptions(references, saved, setDefault), {
      title: setDefault ? '设置本仓库默认基点' : newReview ? '新建审阅 · 选择基点' : '选择基点',
      placeHolder: setDefault ? '只设置此仓库的默认来源，当前审阅继续使用已固定的 commit' : '选好后固定不变，右侧始终为当前分支＋工作区'
    });
    if (!choice) return;
    const source = choice.chooseCommit ? await pickCommit(service.repo) : choice.source;
    if (!source) return;
    if (setDefault) {
      await service.repo.resolve(source.ref);
      await service.state.setDefaultBase(source);
      await this.refreshSettings();
      void vscode.window.showInformationMessage('已将 ' + source.label + ' 设为本仓库默认基点。当前审阅的 commit 保持固定。');
      return;
    }
    const base = source.kind === 'branch' ? await service.repo.forkPoint(source.ref) : await service.repo.resolve(source.ref);
    const previous = new Set(service.view.sessions?.map(session => session.id));
    await service.choose(base, source.kind === 'branch' ? source.label + ' 的分叉基点' : '指定提交');
    this.selected = undefined; this.anchor = undefined;
    if (newReview && service.view.session) void vscode.window.showInformationMessage(previous.has(service.view.session.id) ?
      '已打开此分支与基点的已有审阅，进度和评论已保留。' : '已新建审阅，原审阅记录仍保留。');
  }
  /** Move the current CR to another base; reviewed records and comments stay with the CR. */
  private async rebase(): Promise<void> {
    if (!this.service) await this.selectRepository(false);
    const service = this.service, session = service?.view.session;
    if (!service || !session) throw new Error('当前分支还没有 CR，请先新建审阅');
    const references = await service.repo.mainReferences(), saved = await service.state.defaultBase();
    const choice = await vscode.window.showQuickPick(rebaseOptions(references, saved, session), {
      title: '切换当前 CR 的基点', placeHolder: '已审和评论沿用到新基点；改动有变化的文件标为需复审。分支取它与当前 HEAD 的共同祖先'
    });
    if (!choice) return;
    let source: DefaultBase | undefined = choice.source, label: string;
    if (choice.chooseCommit) source = await pickCommit(service.repo);
    else if (choice.enterReference) {
      const value = (await vscode.window.showInputBox({
        title: '切换当前 CR 的基点 · 输入引用', prompt: '分支、标签、提交 SHA 或其他引用；使用它指向的提交，不取共同祖先。只读解析，不 fetch',
        validateInput: text => !text.trim() ? '请输入引用' : text.length > 1024 || /[\0\r\n]/.test(text) ? '引用无效' : undefined
      }))?.trim();
      if (value) source = { kind: 'commit', ref: value, label: value.length > 60 ? value.slice(0, 60) + '…' : value };
    }
    if (!source) return;
    const base = source.kind === 'branch' ? await service.repo.forkPoint(source.ref) : await service.repo.resolve(source.ref);
    label = source.kind === 'branch' ? source.label + ' 的分叉基点' : choice.enterReference ? source.label + ' 指向的提交' : '指定提交';
    if (base === session.base) { void vscode.window.showInformationMessage('新基点与当前基点相同，未切换。'); return; }
    await this.switchBase(service, base, label, session);
  }
  private async switchBase(service: ReviewService, base: string, label: string, expected: { id: string; base: string }, undo = false): Promise<void> {
    if (service !== this.service) throw new Error('当前仓库已切换，请重新选择');
    let result: RebaseResult;
    try { result = await service.rebase(base, label, { session: expected.id, base: expected.base }); }
    catch (error) {
      if (!(error instanceof RebaseRefreshError)) throw error;
      // The switch is saved; the tree shows the read error. Offer the way back here as well.
      this.selected = undefined; this.anchor = undefined; this.overview = undefined;
      this.offerUndo(service, error.message, error.previous, { id: expected.id, base: error.base }, true);
      return;
    }
    this.selected = undefined; this.anchor = undefined; this.overview = undefined;
    if (undo) { void vscode.window.showInformationMessage('已切回原基点 ' + base.slice(0, 8) + '。'); return; }
    this.offerUndo(service, this.rebaseSummary(result), result.previous, { id: result.session.id, base: result.session.base });
  }
  private offerUndo(service: ReviewService, text: string, previous: { base: string; label: string }, now: { id: string; base: string }, failed = false): void {
    const action = '撤销切换';
    void (failed ? vscode.window.showErrorMessage('ReviewSlate：' + text, action) : vscode.window.showInformationMessage(text, action)).then(choice => {
      if (choice !== action || this.disposed) return;
      this.navigation++;
      void this.enqueue(() => this.switchBase(service, previous.base, previous.label, now, true));
    });
  }
  private rebaseSummary(result: RebaseResult): string {
    return '已切换基点到 ' + result.session.base.slice(0, 8) + '：已审 ' + result.reviewed + ' 个文件' + (result.inherited ? '（其中 ' + result.inherited + ' 个沿用切换前的已审）' : '') +
      '，需复审 ' + result.changed + ' 个，待审 ' + result.pending + ' 个。' +
      (result.comments ? '评论 ' + result.comments + ' 条全部保留' + (result.unplaced ? '，其中 ' + result.unplaced + ' 条代码位置待确认' : '') + '。' : '');
  }
  /** The repository and commit of a Git graph context menu, checked before any Git call uses them. */
  private async graphCommit(sourceControl: unknown, historyItem: unknown, title: string): Promise<{ selected: GitRepository; commit: string }> {
    const source = sourceControl as { id?: string; rootUri?: { scheme?: string; fsPath?: string } } | undefined;
    const item = historyItem as { id?: string } | undefined;
    const root = source?.rootUri?.fsPath, commit = item?.id;
    if (source?.id !== 'git' || !root || !path.isAbsolute(root) ||
        !['file', 'vscode-remote'].includes(source.rootUri?.scheme || '') || typeof commit !== 'string' || !isCommit(commit)) {
      throw new Error('请在 Git 图形中右键一个真实提交，再选择“' + title + '”');
    }
    const selected = await GitRepository.open(root);
    if (!(await this.repositories()).some(repo => repo.root === selected.root)) throw new Error('该提交所属仓库不在当前工作区，请先打开它');
    return { selected, commit };
  }
  private async fromCommit(sourceControl: unknown, historyItem: unknown): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任此工作区，再创建审阅');
    const { selected, commit } = await this.graphCommit(sourceControl, historyItem, 'ReviewSlate：以此提交为基点新建审阅');
    const base = await selected.resolve(commit);
    const service = this.service?.repo.root === selected.root ? this.service : new ReviewService(selected, this.context.globalStorageUri.fsPath);
    if (service !== this.service) await service.start(this.context.globalState.get<LegacyComparison>('comparison:' + hash(selected.root)));
    await service.choose(base, 'Git 图形选中的提交');
    await this.adopt(service);
    await vscode.commands.executeCommand('codeReview.files.focus');
  }
  /** Git graph entry: move the current CR of the commit's repository to that commit, keeping its progress. */
  private async rebaseFromCommit(sourceControl: unknown, historyItem: unknown): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任此工作区，再切换基点');
    const { selected, commit } = await this.graphCommit(sourceControl, historyItem, 'ReviewSlate：切换当前 CR 的基点到此提交');
    const current = this.service?.repo.root === selected.root ? this.service : undefined;
    const service = current || new ReviewService(selected, this.context.globalStorageUri.fsPath);
    // The tree is often hidden while the Git graph is in use, so its view may predate a branch switch: read
    // the current branch's CR now. A CR whose old base cannot be read, e.g. over the size limit, can still be moved.
    try { if (current) await service.refresh(); else await service.start(this.context.globalState.get<LegacyComparison>('comparison:' + hash(selected.root))); }
    catch (error) {
      // A failed read may keep the CR of the branch left behind; continue only with the current branch's CR.
      const branch = await service.repo.branch().catch(() => undefined);
      if (!branch || service.view.session?.branch?.key !== branch.key) throw error;
    } finally {
      // As after a tree refresh, a file selected in another CR or under another base no longer applies.
      if (service === this.service && (this.selected?.session.id !== service.view.session?.id || this.selected?.session.base !== service.view.session?.base)) {
        this.selected = undefined; this.anchor = undefined;
      }
    }
    const session = service.view.session;
    if (!session) throw new Error('该仓库当前分支还没有 CR，请先新建审阅');
    let base = await selected.resolve(commit), label = 'Git 图形选中的提交';
    if (service !== this.service) await this.adopt(service);
    await vscode.commands.executeCommand('codeReview.files.focus');
    if (base !== session.base) {
      // The graph also lists upstream commits the branch does not contain yet; their changes would show reversed.
      // Unrelated histories make merge-base fail without output; its raw command line is no help to the user.
      let fork: string | undefined;
      try { fork = await selected.forkPoint(base); } catch { fork = undefined; }
      if (fork !== base) {
        const keep = '仍以此提交为基点', useFork = fork ? '改用共同祖先 ' + fork.slice(0, 8) : undefined, reversed = '以它为基点时，它包含而当前分支没有的改动会以反向改动出现在 Diff 中。';
        const choice = await vscode.window.showWarningMessage(fork ? '所选提交 ' + base.slice(0, 8) + ' 不在当前分支的历史中' : '无法确认所选提交 ' + base.slice(0, 8) + ' 与当前分支的关系', {
          modal: true, detail: fork ? reversed + '分支还没有 rebase 到它时，通常应使用它与当前 HEAD 的共同祖先。'
            : '没有取得它与当前 HEAD 的共同祖先：两者的历史可能不相交，也可能是 Git 读取失败。' + reversed
        }, ...(useFork ? [useFork] : []), keep);
        if (useFork && fork && choice === useFork) { base = fork; label = 'Git 图形选中提交与 HEAD 的共同祖先'; }
        else if (choice !== keep) return;
      }
    }
    if (base === session.base) { void vscode.window.showInformationMessage('新基点与当前基点相同，未切换。'); return; }
    await this.switchBase(service, base, label, session);
  }
  private async newFromCommit(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任此工作区，再创建审阅');
    if (!this.service) await this.selectRepository(false);
    const service = this.service;
    if (!service) return;
    const source = await pickCommit(service.repo);
    if (!source) return;
    const previous = new Set(service.view.sessions?.map(session => session.id));
    await service.choose(source.ref, '指定提交');
    this.selected = undefined; this.anchor = undefined;
    if (service.view.session) void vscode.window.showInformationMessage(previous.has(service.view.session.id) ?
      '已打开此分支与基点的已有审阅，进度和评论已保留。' : '已新建审阅，原审阅记录仍保留。');
    await vscode.commands.executeCommand('codeReview.files.focus');
  }
  private async purgeReview(node: HistoryNode): Promise<void> {
    const service = this.service, session = node.review;
    if (!service || !session) throw new Error('请先选择一条审阅记录');
    const confirm = await vscode.window.showWarningMessage('永久删除这条 CR？', {
      modal: true,
      detail: '仓库：' + service.repo.root + '\n分支：' + session.branch!.label + '\n固定基点：' + session.base +
        '\n\n将永久清理这轮 CR 保存的已审记录、快照、评论和 Agent 回复，不能恢复。项目代码和其他 CR 保留。'
    }, '永久删除');
    if (confirm !== '永久删除') return;
    const result = await service.purgeReview(session.id);
    const keys = new Set(this.context.workspaceState.get<string[]>('discardedReviewDrafts') || []);
    const targets = new Map(result.targets.map(target => [target.target + ':' + target.path, target]));
    for (const target of result.targets) {
      const pieces = target.path.split('/');
      for (let i = 1; i < pieces.length; i++) {
        const directory = pieces.slice(0, i).join('/');
        targets.set('directory:' + directory, { path: directory, target: 'directory' });
      }
    }
    for (const target of targets.values()) {
      const suffix = (target.target === 'directory' ? '\0directory' : '') + '\0' + target.path;
      keys.add(hash(service.repo.root + '\0' + result.session.id + suffix));
      if (result.session.commentScopes?.length) keys.add(hash(service.repo.root + suffix));
    }
    await this.context.workspaceState.update('discardedReviewDrafts', [...keys]);
    if (this.selected?.session.id === session.id) { this.selected = undefined; this.anchor = undefined; }
    for (const [uri, entry] of this.documents) if (entry.root === service.repo.root && entry.selection.session.id === session.id) this.documents.delete(uri);
    await this.refresh();
    void vscode.window.showInformationMessage('已永久删除这条 CR。');
  }
  private renderHistory(): void {
    const service = this.service;
    if (!service) return;
    const root = service.repo.root, data = service.view;
    const others = this.repositoryRoots.length > 1 ? this.repositoryRoots.filter(item => item !== root)
      .map(item => this.otherReviews.get(item) || { root: item, sessions: [], loading: true }) : [];
    this.history.render(data, root, others);
    this.historyView.description = others.length ? path.basename(root) + (data.branch ? ' · ' + data.branch.label : '') : data.branch?.label;
  }
  private render(error?: string): void {
    const active = vscode.window.activeTextEditor;
    void vscode.commands.executeCommand('setContext', 'codeReview.commentable', !!(active && this.entryFor(active.document.uri)?.full));
    void vscode.commands.executeCommand('setContext', 'codeReview.treeFiltered', this.filter !== 'all');
    const service = this.service;
    const dirty = this.dirtyFiles();
    this.renderedDirty = JSON.stringify([...dirty].sort());
    if (!service) {
      this.settings.render();
      this.tree.render({ files: [], notes: { comments: [], replies: new Map() } }, dirty, this.filter);
      this.history.render({ files: [], notes: { comments: [], replies: new Map() } });
      this.historyView.description = undefined;
      this.view.description = undefined; this.view.badge = undefined;
      this.renderPanel(error); return;
    }
    const data = service.view;
    this.tree.render(data, dirty, this.filter);
    this.renderHistory();
    this.view.description = path.basename(service.repo.root) + (data.branch ? ' · ' + data.branch.label : '');
    const changes = data.files.filter(file => !file.commentOnly), reviewed = changes.filter(file => file.status === 'reviewed' && !file.error && !dirty.has(file.path)).length;
    const status = data.error ? '读取失败，已有数据保留' : data.session ? (this.filter === 'all' ? '' : '全部范围 ') + reviewed + '/' + changes.length + ' 已审 · 保存后的工作区' : undefined;
    this.view.message = this.filter === 'all' ? status : '筛选：' + treeFilterLabels[this.filter] + (status ? ' · ' + status : '');
    this.view.badge = !data.error && changes.length > reviewed ? { value: changes.length - reviewed, tooltip: '待审文件' } : undefined;
    this.renderPanel(error);
  }
  private renderPanel(error?: string): void {
    const data = this.service?.view, selection = this.selected;
    const overview = !!this.overview && this.overview === this.pendingKey();
    const targets = new Map<string, { path: string; target?: 'directory'; label: string; pending: number; resolved: number }>();
    if (!overview && selection?.target === 'directory') for (const comment of data?.notes.comments || []) {
      if (!comment.path.startsWith(selection.file + '/')) continue;
      const key = (comment.target || 'file') + ':' + comment.path;
      const target = targets.get(key) || { path: comment.path, target: comment.target === 'directory' ? 'directory' as const : undefined,
        label: comment.path.slice(selection.file.length + 1) + (comment.target === 'directory' ? '/' : ''), pending: 0, resolved: 0 };
      if (comment.state === 'open') target.pending++; else target.resolved++;
      targets.set(key, target);
    }
    const current = selection?.target !== 'directory' ? selection?.pair : undefined;
    const labels = { file: '文件评论', exact: '原位置', moved: '已跟随行号变化', changed: '相关代码已变化', unavailable: '位置待确认' };
    this.panel.render({
      repositoryKey: this.service ? hash(this.service.repo.root) : undefined,
      reviewId: data?.session?.id, reviewIds: data?.sessions?.filter(session => !data.purgePending?.includes(session.id)).map(session => session.id),
      discardDraftKeys: this.context.workspaceState.get<string[]>('discardedReviewDrafts'),
      key: data?.error ? undefined : overview ? this.overview : selection?.key,
      draftKey: overview ? this.overview : selection?.draftKey, legacyDraftKey: overview ? undefined : selection?.legacyDraftKey,
      overview, targets: [...targets.values()].sort((a, b) => Number(b.pending > 0) - Number(a.pending > 0) || a.label.localeCompare(b.label)),
      file: overview ? '待处理评论' : selection ? selection.file + (selection.target === 'directory' ? '/' : '') : undefined, target: overview ? undefined : selection?.target,
      pending: data?.notes.comments.filter(comment => comment.state === 'open').length || 0,
      error: error || data?.error,
      anchor: this.anchor ? (this.anchor.side === 'left' ? '基点' : '工作区') + '侧 ' + (this.anchor.start + 1) + '–' + (this.anchor.end + 1) + ' 行' : undefined,
      quote: this.anchor?.selected.join('\n'),
      deleted: overview ? [] : (data?.notes.deleted || []).filter(comment => sameTarget(comment, selection?.file, selection?.target)).map(({ id, revision, body }) => ({ id, revision, body })),
      cards: (data?.notes.comments || []).filter(comment => overview ? comment.state === 'open' : sameTarget(comment, selection?.file, selection?.target))
        .sort((a, b) => overview ? a.path.localeCompare(b.path) || (a.target || 'file').localeCompare(b.target || 'file') || a.createdAt.localeCompare(b.createdAt) : 0).map(comment => {
        const row = overview ? data?.files.find(file => file.path === comment.path) : current;
        const location = locate(comment.anchor, row && 'error' in row && row.error ? undefined : row), reply = data?.notes.replies.get(comment.id);
        return {
          id: comment.id, revision: comment.revision, body: comment.body, status: noteStatus(comment, reply),
          targetLabel: overview ? comment.path + (comment.target === 'directory' ? '/' : '') : undefined,
          resolved: comment.state === 'resolved',
          location: comment.target === 'directory' ? '目录评论' : labels[location.kind] + (location.start !== undefined ? ' · ' + (location.start + 1) + '–' + (location.end! + 1) + ' 行' : ''),
          quote: comment.anchor?.selected.join('\n'),
          reply: reply ? (replyMatches(comment, reply) ? '' : '旧版本回复：\n') + reply.body : undefined,
          canLocate: location.start !== undefined
        };
      })
    });
  }
  private async mark(node: TreeNode | undefined, checked: boolean, allowBatch = this.filter === 'all'): Promise<void> {
    const service = this.service;
    if (!service?.view.session) throw new Error('请先选择基点');
    const batch = !node || node.kind === 'folder';
    const checkFilter = (): void => {
      if (batch && (!allowBatch || this.filter !== 'all')) throw new Error('筛选时请切换到全部后批量标记');
    };
    checkFilter();
    const root: TreeNode = node || { kind: 'folder', id: 'root', label: '', path: '', session: service.view.session.id, children: this.tree.nodes };
    if (!filesIn(root).length) return;
    const request = markRequest(root, checked);
    const guard = (): void => {
      checkFilter();
      if (!checked) return;
      const dirty = [...this.dirtyFiles()].find(file => request.directory !== undefined ? (!request.directory || file.startsWith(request.directory + '/')) : request.files.some(item => item.path === file));
      if (dirty) throw new Error(dirty + ' 有未保存修改，请先保存并查看最新 Diff，再标记已审');
    };
    guard(); await service.mark(request, guard);
  }
  private document(selection: Selection, snapshot: Pair, side: 'left' | 'right', full: boolean, metadata: boolean, root = this.service!.repo.root): vscode.Uri {
    const identity = hash(root + '\0' + selection.session.id + '\0' + (full ? 'full' : 'since') + '\0' + side);
    const uri = vscode.Uri.from({ scheme: 'code-review', authority: identity, path: '/' + selection.file });
    const previous = this.documents.get(uri.toString()), text = snapshotText(snapshot[side], metadata);
    this.documents.set(uri.toString(), { selection, side, full: full && !metadata, text, root });
    if (previous && previous.text !== text) this.documentChanged.fire(uri);
    return uri;
  }
  private async workingDocument(selection: Selection, service = this.service!, current: () => boolean = () => true): Promise<vscode.Uri | undefined> {
    const file = await service.repo.editablePath(selection.file, selection.pair.right);
    if (!file || !current()) return;
    const uri = vscode.Uri.file(file);
    this.documents.set(uri.toString(), { selection, side: 'right', full: true, live: true, root: service.repo.root, text: snapshotText(selection.pair.right) });
    return uri;
  }
  private async showDiff(selection: Selection, pair: Pair, title: string, full = true, service = this.service!, current: () => boolean = () => true): Promise<void> {
    const metadata = pair.left.mode !== pair.right.mode && pair.left.data.equals(pair.right.data);
    const working = full && !metadata ? await this.workingDocument(selection, service, current) : undefined;
    await service.assertCurrent(selection.session);
    if (!current() || service !== this.service || service.view.session?.id !== selection.session.id) return;
    const left = this.document(selection, pair, 'left', full, metadata, service.repo.root);
    const right = working || this.document(selection, pair, 'right', full, metadata, service.repo.root);
    const navigation = this.navigation, identity = left.toString();
    this.openingDiffs.set(identity, navigation);
    try { await vscode.commands.executeCommand('vscode.diff', left, right, title + ' · ' + selection.file, { preview: true }); }
    finally { if (this.openingDiffs.get(identity) === navigation) this.openingDiffs.delete(identity); }
    if (!current()) return;
    void vscode.commands.executeCommand('setContext', 'codeReview.commentable', full && !metadata);
  }
  private async open(node?: TreeNode, since = false, current = this.navigationGuard()): Promise<void> {
    if (!current()) return;
    if (node?.kind === 'folder') { await this.openDirectory(node, current); return; }
    if (!node?.path || !this.service) { void vscode.window.showInformationMessage('请先点击一个文件'); return; }
    const service = this.service;
    if (since) await this.refresh();
    if (!current()) return;
    const selected = await service.openFile(node.path, node.session, current);
    if (!selected || !current() || service !== this.service) return;
    this.selected = selected; this.anchor = undefined; this.overview = undefined;
    this.renderPanel(); this.panel.show();
    if (!since) { await this.showDiff(selected, selected.pair, '基点 → 当前工作区', true, service, current); return; }
    const previous = await service.previous(node.path);
    if (!current()) return;
    if (!previous) { void vscode.window.showInformationMessage('此文件还没有已审快照'); return; }
    const sides = (['right', 'left'] as const).filter(side => snapshotId(previous[side]) !== snapshotId(selected.pair[side]));
    if (!sides.length) { void vscode.window.showInformationMessage('上次审阅后文件没有变化'); return; }
    // After a base switch, replaying the reviewed change onto the new base leaves only what differs from it.
    const replayable = sides.includes('left') && [previous.left, previous.right, selected.pair.left, selected.pair.right].every(snapshot => textLines(snapshot));
    const options = [
      ...(replayable ? [{ label: '与上次已审改动的差别', description: '把上次审过的改动放到新基点上，再与现在对比', side: 'replay' as const }] : []),
      ...sides.map(side => ({ label: side === 'right' ? '工作区的变化' : '基点的变化', description: side === 'left' && replayable ? '新旧基点之间的改动，不属于本分支' : undefined, side }))
    ];
    const choice = options.length === 1 ? options[0].side : (await vscode.window.showQuickPick(options, { title: '查看哪一种变化' }))?.side;
    if (!choice || !current()) return;
    if (choice === 'replay') {
      const replayed = replay(previous, selected.pair.left);
      if (!replayed) { void vscode.window.showInformationMessage('改动过多，无法比较与上次已审改动的差别，请查看完整 Diff。'); return; }
      const mode = selected.pair.right.mode === '000000' ? '100644' : selected.pair.right.mode;
      const left: Snapshot = { mode, data: Buffer.from(replayed.lines.join('\n')) };
      if (replayed.conflicts) void vscode.window.showInformationMessage(replayed.conflicts + ' 处改动与新基点的改动重叠或相邻，左侧这些位置显示新基点的内容，请重点核对。');
      await this.showDiff(selected, { left, right: selected.pair.right }, '上次已审（放到新基点）→ 现在', false, service, current);
      return;
    }
    await this.showDiff(selected, { left: previous[choice], right: selected.pair[choice] }, '上次已审 → 现在', false, service, current);
  }
  private async openDirectory(node?: TreeNode, current = this.navigationGuard()): Promise<void> {
    if (!current()) return;
    if (node?.kind !== 'folder' || !node.path || !this.service) throw new Error('请先选择一个目录');
    const service = this.service;
    await this.refresh();
    if (!current() || service !== this.service) return;
    if (node.session && node.session !== service.view.session?.id) throw new Error('CR 已改变，请从当前文件树重新选择目录');
    this.selected = service.directorySelection(node.path); this.anchor = undefined; this.overview = undefined;
    this.renderPanel(); this.panel.show();
  }
  private async selectCode(current = this.navigationGuard()): Promise<void> {
    if (!current()) return;
    const service = this.service;
    const editor = vscode.window.activeTextEditor;
    const entry = editor && this.entryFor(editor.document.uri);
    if (!entry || !entry.full) throw new Error('请在本工具的完整 Diff 中选中代码，再添加评论');
    const selection = editor!.selection;
    if (selection.isEmpty) throw new Error('请先选中代码');
    if (entry.live) {
      if (editor!.document.isDirty) throw new Error('请先保存代码修改，再选中代码添加评论');
      await this.refresh();
      if (!current() || service !== this.service) return;
      if (!this.entryFor(editor!.document.uri)) throw new Error('基点已改变，请重新打开 Diff 后再评论');
      const captured = await service!.capture(entry.selection.file);
      const normalize = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const editable = await service!.repo.editablePath(captured.file, captured.pair.right);
      if (!current() || service !== this.service) return;
      if (editor!.document.isDirty || !editable ||
          normalize(editor!.document.getText()) !== normalize(decode(captured.pair.right.data))) throw new Error('编辑器与已保存文件不一致，请保存或重新打开 Diff 后再评论');
      entry.selection = captured;
    }
    if (!current()) return;
    const end = selection.end.line > selection.start.line && selection.end.character === 0 ? selection.end.line - 1 : selection.end.line;
    this.selected = entry.selection; this.overview = undefined;
    this.anchor = anchorFor(entry.selection.pair[entry.side], entry.side, selection.start.line, end);
    this.panel.show(); this.renderPanel();
  }
  private async panelAction(message: PanelMessage, context = this.panelContext()): Promise<void> {
    const { service, selected, anchor, current } = context;
    if (message.action === 'handoff') return this.handoff();
    if (message.action === 'pending') return this.showPending(current);
    if (message.action === 'selection') {
      if (selected?.target === 'directory') throw new Error('目录评论不绑定代码行，请先打开需要评论的文件');
      return this.selectCode(current);
    }
    if (['openTarget', 'locate', 'clear'].includes(message.action) && !current()) return;
    const overviewKey = service && context.session ? hash(service.repo.root + '\0' + context.session.id + '\0pending-comments') : undefined;
    const overview = !!context.overview && context.overview === overviewKey && message.key === context.overview;
    if (!service || service !== this.service || (!overview && (!selected || message.key !== selected.key))) throw new Error('当前评论对象已切换，草稿已保留');
    const session = overview ? context.session : selected!.session;
    if (!session) throw new Error('当前审阅已切换，草稿已保留');
    await service.assertCurrent(session);
    const guard = (): Promise<void> => service.assertCurrent(session);
    if (message.action === 'openTarget') {
      await this.refresh(); await guard();
      if (!current() || service !== this.service) return;
      const comment = service.view.notes.comments.find(item => message.id ? item.id === message.id : sameTarget(item, message.path, message.target));
      if (!comment || (!overview && (selected?.target !== 'directory' || !comment.path.startsWith(selected.file + '/')))) throw new Error('该评论位置已变化，请刷新后重试');
      const target = comment.target === 'directory' ? 'directory' : undefined;
      const node = await this.visibleCommentTarget(comment.path, target, service, session.id, current);
      if (!current() || service !== this.service) return;
      if (!node || node.session !== session.id) throw new Error('该评论位置已变化，请刷新后重试');
      if (comment.target === 'directory') await this.openDirectory(node, current); else await this.open(node, false, current);
      const targetNode = this.tree.findTarget(comment.path, target);
      if (current() && targetNode?.session === session.id) await this.view.reveal(targetNode, { select: true, focus: true });
      return;
    }
    if (overview && ['add', 'clear', 'restore'].includes(message.action)) throw new Error('请先打开具体文件或目录再操作');
    if (message.action === 'delete' || message.action === 'restore') {
      const notes = service.view.notes;
      const target = [...notes.comments, ...(notes.deleted || [])].find(item => item.id === message.id && (overview || sameTarget(item, selected?.file, selected?.target)));
      if (!target) throw new Error('评论不存在，请刷新');
      if (message.action === 'delete') await service.comments.remove(target.id, message.revision || '', guard);
      else await service.comments.restore(target.id, message.revision || '', guard);
      await this.refresh(); return;
    }
    if (message.action === 'clear') {
      if (current() && this.selected?.key === selected?.key && this.anchor === anchor) this.anchor = undefined;
      return;
    }
    if (message.action === 'add') {
      await service.add(selected!, message.body || '', anchor, message.requestId);
      if (current() && this.selected?.key === selected?.key && this.anchor === anchor) this.anchor = undefined;
      return;
    }
    const comment = service.view.notes.comments.find(item => item.id === message.id && (overview || sameTarget(item, selected?.file, selected?.target)));
    if (!comment) throw new Error('评论不存在，请刷新');
    if (message.action === 'locate') {
      await this.refresh();
      if (!current() || service !== this.service) return;
      const row = service.view.files.find(file => file.path === comment.path);
      const position = locate(comment.anchor, row?.error ? undefined : row);
      if (!comment.anchor || position.start === undefined || !row) throw new Error('位置待确认，请结合原片段检查');
      const targetNode = await this.visibleCommentTarget(comment.path, undefined, service, session.id, current);
      if (!current() || service !== this.service) return;
      if (targetNode?.session === session.id) await this.view.reveal(targetNode, { select: true, focus: false });
      if (!current() || service !== this.service) return;
      const selected = service.selection(comment.path);
      const working = comment.anchor.side === 'right' && !this.dirtyFiles().has(selected.file) ? await this.workingDocument(selected, service, current) : undefined;
      if (!current() || service !== this.service) return;
      const uri = working || this.document(selected, row, comment.anchor.side, true, false, service.repo.root);
      await vscode.window.showTextDocument(uri, { preview: false, selection: new vscode.Range(position.start, 0, position.end! + 1, 0) });
      return;
    }
    await service.comments.update(comment.id, message.revision || '', message.action === 'edit' ? { body: message.body || '' } : { state: message.action === 'resolve' ? 'resolved' : 'open' }, guard);
    await this.refresh();
  }
  private async handoff(): Promise<void> {
    if (!this.service) throw new Error('请先打开 Git 仓库');
    await this.refresh();
    const { session, notes } = this.service.view;
    if (!session || !notes.comments.some(comment => comment.state === 'open')) { void vscode.window.showInformationMessage('当前 CR 没有未解决的评论'); return; }
    await this.service.assertCurrent(session);
    await vscode.env.clipboard.writeText(handoffText(this.service.repo.root, vscode.env.remoteName, session));
    void vscode.window.showInformationMessage('已复制，粘贴给你使用的 Agent 即可');
  }
  private async copyBase(node?: TreeNode): Promise<void> {
    const base = node?.base || this.service?.view.session?.base;
    if (!isCommit(base)) throw new Error('请先选择对比起点');
    await vscode.env.clipboard.writeText(base);
    void vscode.window.showInformationMessage('已复制对比起点的完整 commit SHA');
  }
  private async showPending(current = this.navigationGuard()): Promise<void> {
    if (!current()) return;
    if (!this.service) throw new Error('请先打开 Git 仓库');
    const service = this.service;
    await this.refresh();
    if (!current() || service !== this.service) return;
    const { session } = service.view;
    if (!session) throw new Error('请先选择一轮 CR');
    await service.assertCurrent(session);
    if (!current() || service !== this.service) return;
    this.overview = this.pendingKey(); this.selected = undefined; this.anchor = undefined;
    this.renderPanel(); this.panel.show();
  }
  private pendingKey(): string | undefined {
    const session = this.service?.view.session;
    return session ? hash(this.service!.repo.root + '\0' + session.id + '\0pending-comments') : undefined;
  }
  dispose(): void {
    this.disposed = true; clearInterval(this.timer);
    this.listeners.forEach(listener => listener.dispose()); this.documents.clear(); this.openingDiffs.clear();
  }
}
export function activate(context: vscode.ExtensionContext): unknown {
  if (!vscode.workspace.isTrusted) return;
  const app = new ReviewExtension(context); context.subscriptions.push(app);
  return context.extensionMode === vscode.ExtensionMode.Test ? app : undefined;
}
export function deactivate(): void {}
