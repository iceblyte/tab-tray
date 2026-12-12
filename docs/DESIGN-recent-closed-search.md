# 方案设计：最近关闭的搜索

| | |
|---|---|
| 状态 | **方案待确认，未开始开发** |
| 日期 | 2026-12-12 |
| 目标 | 在「最近关闭」列表内查找，不扩大到全局搜索或正文 |
| 涉及 | `src/ui/recent-closed-modal.ts`、`styles.css`、`src/i18n/*` |
| 上游 | [DESIGN-v1.1.md](./DESIGN-v1.1.md) §2.6 |

---

## 0. 先纠正一个前提：搜索框已经存在

`8a06da5` 实现「最近关闭」时就已经带了搜索，代码在 `src/ui/recent-closed-modal.ts:60-69`：

```ts
const input = this.contentEl.createEl('input', { type: 'search', cls: 'tt-search' });
input.addEventListener('input', () => { this.#query = input.value; this.#render(); });
```

匹配逻辑（`#visible()`，第 97 行）：

```ts
const search = prepareFuzzySearch(query);
return this.#options.entries.filter((entry) => search(displayName(entry.path)) !== null);
```

所以现在**已经有**：模糊匹配、大小写不敏感、实时过滤、无结果提示、「全部重新打开」作用于过滤后的结果。

如果你打开后没看到它，可能是三种情况：列表为空（栈里没有条目时整个输入框都不渲染，见 `onOpen` 的早返回）、输入框在标题下方第一行但样式接近普通文本框、或者你期待它出现在侧栏而不是模态框里。

**因此这份方案不是「加搜索」，而是「把已有的搜索补成能用的搜索」。** 下面是它现在真正缺的东西。

---

## 1. 现状盘点

| 能力 | 现状 | 问题 |
|---|---|---|
| 匹配范围 | 只匹配**文件名**（`displayName`，含扩展名） | 记得「在 daily/ 下面那个」就搜不到，路径完全不参与 |
| 排序 | 保持关闭顺序（新的在前） | 命中的条目可能沉在第 15 行，搜索等于没提速 |
| 键盘 | 只能点 | 输入完按 Enter **什么都不发生**，↑↓ 不动。这是最伤的一条 |
| 高亮 | 无 | 不知道命中的是哪几个字 |
| 空态 | `tabs.noResults` | 没区分「这次会话没关过」和「关了但没匹配上」 |
| 搜索历史 | 无 | 不打算加 |

**规模提醒**：栈上限 20 条（`DEFAULT_CLOSED_CAPACITY`）。20 条里做搜索，收益不在「条数太多」，而在「名字记不全」。这决定了排序和高亮是锦上添花，**键盘才是刚需**——否则用户打完字还是要用鼠标。

---

## 2. 三档范围（建议选 B）

| 档 | 内容 | 工作量 | 解决什么 |
|---|---|---|---|
| A | 键盘：↑↓ 移动、Enter 打开、Cmd/Ctrl+Enter 全部、Esc 清空/关闭 | 小 | 搜索能用起来 |
| **B（推荐）** | A + 路径参与匹配（名称优先）+ 空态区分 | 中 | 记得目录也能搜到 |
| C | B + 按分数排序 + 命中高亮 | 中偏大 | 结果好找、看得见命中 |

推荐 B：A 不够（还是搜不到目录），C 在 20 条量级上收益递减，而且排序要先确认 `score` 方向、高亮要处理区间合并，容易出错。C 可以留到有反馈再说。

---

## 3. 方案 B 设计

### 3.1 匹配：名称优先，路径兜底

```ts
// 纯函数，可单测；search 注入，避免把 Obsidian 的匹配器当成被测对象
export interface ClosedMatch {
	entry: ClosedEntry;
	/** 命中的是文件名还是仅路径。 */
	scope: 'name' | 'path';
	/** 文件名上的命中区间，用于高亮（C 档才用）。 */
	matches: SearchMatchPart[];
}

export function matchClosed(
	entries: readonly ClosedEntry[],
	query: string,
	search: (text: string) => SearchResult | null,
): ClosedMatch[]
```

规则：

1. 先用 `displayName(path)` 匹配 → 命中记 `scope: 'name'`。
2. 名称没命中时，再用**完整路径**匹配 → 命中记 `scope: 'path'`。
3. 两段都命中时只保留名称命中（不重复出行）。
4. 空 query 直接返回全部，`scope: 'name'`。

**为什么是「兜底」而不是「同时匹配」**：同时匹配会让 `2026/12/12` 这种目录名把一堆无关文件拉进来。名称优先保证用户打文件名时结果干净，打目录时再放宽。

**副作用**：`scope: 'path'` 的行要在名称下面加一行淡色目录（`folderOf(path)`），否则用户看到 `note.md` 却不知道为什么它被匹配——因为命中的字在没显示的路径里。

### 3.2 排序

- **搜索中**：按 `scope`（name 先于 path），组内保持关闭顺序（新的在前）。**不按 score 排**——B 档刻意不碰 score，避免「分数方向搞反」这种静默 bug（见 §6）。
- **未搜索**：完全保持现状。

### 3.3 键盘与 ARIA

这是 B 档的主要工作量，也是唯一需要改结构的地方。

**现状**：每行是 `<button class="tt-recent-row">`，焦点可以停在行上。
**目标**：焦点**始终留在输入框**，行不可聚焦，用 `aria-activedescendant` 指当前行。理由：搜索框和列表是两个焦点区，用户打完字要按 Tab 才能到列表，很别扭；listbox 模式是搜索框 + 结果列表的标准解。

```
input[role="combobox"] aria-expanded="true" aria-controls="tt-recent-list"
                          aria-activedescendant="tt-recent-<idx>"
div#tt-recent-list[role="listbox"]
  div.tt-recent-row[role="option"][aria-selected][id="tt-recent-<idx>"]
```

按键：

| 键 | 行为 |
|---|---|
| ↑ / ↓ | 移动高亮行（首尾循环） |
| Enter | 打开当前高亮行；无高亮时打开第一行 |
| Cmd/Ctrl + Enter | 打开当前**过滤后**的全部（等同按钮） |
| Esc | 有 query 时先清空并重渲染；query 为空时关闭模态框 |
| Home / End | 可选，列表短，可不做 |

**注意**：行从 `<button>` 改成 `<div role="option">` 后，鼠标点击仍要能用（`onclick` 保留），但**不能**再靠原生按钮的键盘行为——键盘路径全在输入框上。这是一次完整的替换，不要一半 button 一半 option（上个月侧栏 a11y 收尾踩过「按钮套按钮」的坑，见 `9a537d7`）。

### 3.4 高亮（C 档，B 档不做）

`prepareFuzzySearch` 返回的 `matches` 是 `[start, end]` 区间数组（`SearchMatchPart = [number, number]`，`obsidian.d.ts:8071`）。渲染时必须用 **text node 拼接**，不能 `innerHTML`——和 `renderTemplate` 的立场一致（分组名里的 `<img onerror>` 必须是惰性的）。

区间要合并重叠（`[[0,2],[1,4]]` → `[[0,4]]`），否则会切出嵌套 `<mark>`。

### 3.5 空态

| 情况 | 文案 |
|---|---|
| 栈空（打开模态框时） | 现有 `modal.recentClosed.empty`：本次会话还没关闭过 |
| 有栈、无匹配 | 新增 `modal.recentClosed.noMatch`：「没有匹配「{query}」的已关闭标签」 |

区分这两句是因为它们导向完全不同的下一步：前者说明功能还没被用上，后者说明搜索词该换。

### 3.6 「全部重新打开」保持不变

它现在作用于**过滤后**的集合（`#visible().map(...)`），这个语义是对的：搜索 `daily` 再点「全部重新打开」= 恢复所有 daily 下的已关闭标签。设计里显式保留，并在按钮上体现数量（`全部重新打开（3）`），否则用户不知道会开几个。

---

## 4. 明确不做

| 不做 | 原因 |
|---|---|
| 把已关闭标签混进侧栏搜索 | 侧栏搜索是「找还开着的东西」；把已关闭的混进去，点一下会新开标签，行为不一致 |
| 搜索正文内容 | 栈里只有路径，正文搜索要读文件，是另一个量级的事 |
| 搜索历史 / 收藏 | 20 条的会话级列表，没有沉淀价值 |
| 匹配关闭原因（「收起」/「手动」） | 那是元数据，不是用户找文件的线索 |
| 持久化搜索状态 | 视图状态，关掉即失效 |

---

## 5. 落点与测试

**新增**
- `src/ui/recent-closed-search.ts` — `matchClosed()` 纯函数，**不 import obsidian 的值**（`search` 由调用方注入），可在 Node 下单测
- `tests/recent-closed-search.test.ts`

**改动**
- `src/ui/recent-closed-modal.ts` — 行改 `role="option"`、输入框加 combobox 属性、键盘处理、`scope: 'path'` 的副标题
- `styles.css` — `.tt-recent-row[aria-selected="true"]`、`.tt-recent-folder`
- `src/i18n/en.ts` / `zh-cn.ts` — `modal.recentClosed.noMatch`、`modal.recentClosed.reopenAllCount`

**测试（纯函数部分）**
- 名称命中 → `scope: 'name'`
- 名称不命中、路径命中 → `scope: 'path'`
- 名称和路径都命中 → 只出一条，`scope: 'name'`
- 空 query → 返回全部且保持原顺序
- 无匹配 → 空数组
- 注入的 search 被调用的次数：名称命中时**不应**再查路径（避免无谓工作）

**手工验收（真实 Obsidian）**
- 打字后 Enter 打开第一行；↑↓ 能换行；Esc 先清空再关闭
- 搜 `daily` 能搜到 `daily/2026-12-12.md`，且行下方显示 `daily`
- 搜不到时提示的是「没有匹配」而不是「还没关闭过」

---

## 6. 风险

| 风险 | 等级 | 处理 |
|---|---|---|
| **`SearchResult.score` 的方向没写进 d.ts**（升序还是降序更优未知） | 中 | B 档刻意不按 score 排序，绕开这个不确定性；要做 C 档必须先在真实环境打表验证，写反会静默变成「最差优先」 |
| listbox 改造半途而废 → 键盘和鼠标行为不一致 | 中 | 一次性替换，行不再可聚焦；验收必须只用键盘走一遍 |
| 路径匹配把无关结果拉进来 | 低 | 名称优先 + 路径只做兜底 |
| 高亮用 innerHTML 导致文件名注入 | 低 | 只拼 text node（若做 C 档） |

---

## 7. 需要你确认

1. **范围**：A（只补键盘）/ **B（键盘 + 路径，推荐）** / C（再加排序与高亮）？
2. **入口**：仍然只在模态框里？还是你其实想要侧栏里也有一段「最近关闭」？（我们之前决定用模态框，理由是侧栏已有四段太挤——如果你现在想要侧栏，我改设计）
3. **Esc 行为**：先清空再关闭（推荐，接近浏览器）/ 直接关闭？

确认后我按 B 档实现，先落 `matchClosed()` 与单测，再改模态框的键盘层。
