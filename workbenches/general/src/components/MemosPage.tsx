import { FileText, Plus, Search, Pin } from "lucide-react";
import { Button, EmptyState, Input, ListRow } from "@workbench/ui";
import { filterMemos, knownTags, memoTitle } from "../api";
import { markdownSummary } from "../markdown";
import { workspace } from "../workspace-store";
import { MemoEditor } from "./MemoEditor";
import { WorkspacePageActions } from "./WorkspacePageActions";

function updatedLabel(value: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);
}
export function MemosPage({
  headerActionsTarget,
}: { headerActionsTarget?: HTMLElement | null } = {}) {
  const state = workspace.useWorkspace();
  const memos = filterMemos(state.memos, { query: state.query, tag: state.tag });
  const selected = state.memos.find((memo) => memo.id === state.selectedId);
  const tags = knownTags(state.memos);
  const filtered = Boolean(state.query || state.tag);
  const createMemo = () => void state.createMemo();
  return (
    <>
      <WorkspacePageActions target={headerActionsTarget}>
        <span className="memo-search">
          <Search size={15} aria-hidden="true" />
          <Input
            type="search"
            className="h-8 pl-8"
            aria-label="搜索备忘录"
            placeholder="搜索标题、正文或标签"
            value={state.query}
            onChange={(event) => state.setQuery(event.target.value)}
          />
        </span>
        <select
          className="workspace-filter"
          aria-label="按标签筛选"
          value={state.tag}
          onChange={(event) => state.setTag(event.target.value)}
        >
          <option value="">所有标签</option>
          {tags.map((tag) => (
            <option key={tag} value={tag}>
              {tag}
            </option>
          ))}
        </select>
        <Button size="sm" onClick={createMemo} disabled={state.busy}>
          <Plus aria-hidden="true" />
          新建备忘录
        </Button>
      </WorkspacePageActions>
      <div className="memos-page">
        <aside className="memo-list-pane" aria-label="备忘录列表">
          <div className="workspace-list-heading">
            <h2>{filtered ? "搜索结果" : "全部备忘录"}</h2>
            <span>{memos.length} 条</span>
          </div>
          <div className="memo-list" role="list" aria-label="搜索结果">
            {memos.map((memo) => (
              <div role="listitem" key={memo.id}>
                <ListRow
                  title={
                    <span className="memo-card-title">
                      {memo.pinned && (
                        <Pin size={13} className="text-primary" aria-label="已置顶" />
                      )}
                      <span>{memoTitle(memo)}</span>
                    </span>
                  }
                  description={
                    <>
                      <span className="memo-card-preview">
                        {markdownSummary(memo.content) || "还没有正文"}
                      </span>
                      <span className="memo-card-bottom">
                        <time dateTime={new Date(memo.updated_at).toISOString()}>
                          {updatedLabel(memo.updated_at)}
                        </time>
                        <span>
                          {memo.tags.slice(0, 2).map((tag) => (
                            <span key={tag} className="list-tag">
                              {tag}
                            </span>
                          ))}
                        </span>
                      </span>
                    </>
                  }
                  className="memo-card"
                  selected={memo.id === state.selectedId}
                  disabled={state.busy}
                  onClick={() => void state.selectMemo(memo.id)}
                />
              </div>
            ))}
          </div>
          {memos.length === 0 && filtered && (
            <EmptyState icon={<Search size={20} />} message="没有找到匹配的备忘录" />
          )}
        </aside>
        {selected ? (
          <MemoEditor key={selected.id} memo={selected} />
        ) : (
          <section className="editor-empty" aria-label="编辑备忘录">
            <EmptyState
              icon={<FileText size={24} />}
              message={state.memos.length ? "选择一条备忘录开始编辑。" : "还没有备忘录"}
            />
          </section>
        )}
      </div>
    </>
  );
}
