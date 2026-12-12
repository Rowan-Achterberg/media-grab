import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import {
  FluentProvider, webLightTheme, webDarkTheme, TabList, Tab, Input, Button, Checkbox, Slider,
  Dropdown, Option, ProgressBar, Spinner, Tooltip,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
} from '@fluentui/react-components';
import {
  Search24Regular, Window24Regular, Stop24Regular, ArrowDownload24Regular, ArrowDownload48Regular,
  SelectAllOn24Regular, SelectAllOff24Regular, ArrowSwap24Regular, FolderOpen24Regular,
  Globe20Regular, Video20Regular, MusicNote220Regular, Dismiss16Regular, ArrowClockwise16Regular,
  CheckmarkCircle16Filled, CheckmarkCircle16Regular, ErrorCircle16Filled, Warning16Filled, FolderOpen16Regular,
  ArrowDownload24Filled, DismissCircle24Regular, ChevronDown16Regular, ChevronRight16Regular,
  Folder20Regular, Folder16Regular, WindowNew24Regular,
} from '@fluentui/react-icons';
import advice from '../core/advice';
import { mockApi } from './mock';

const api = window.api || mockApi();
const ACTIVE = ['queued', 'downloading', 'merging'];

const fmtSize = (n) => {
  if (!n) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
};
const fmtDur = (s) => {
  if (!s) return '';
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
const fmtEta = (t) => {
  if (!t.speed || !t.total || t.total <= t.received) return '';
  const s = Math.round((t.total - t.received) / t.speed);
  return s >= 3600 ? `剩余 ${Math.floor(s / 3600)} 小时 ${Math.round((s % 3600) / 60)} 分` : s >= 60 ? `剩余 ${Math.floor(s / 60)} 分 ${s % 60} 秒` : `剩余 ${s} 秒`;
};

/**
 * 按页面层级把条目组织成树，再展平成表格行。
 * 起始页是根；每个子页面是一个节点；只有一个资源且没有下级的页面直接显示为一行。
 */
function buildRows(items, rootName, collapsed) {
  const mk = (key, name, seq) => ({ key, name, seq, items: [], kids: new Map() });
  const root = mk('root', rootName, 0);
  for (const it of items) {
    let node = root;
    for (const p of it.path || []) {
      if (!node.kids.has(p.seq)) node.kids.set(p.seq, mk(`p${p.seq}`, p.name, p.seq));
      node = node.kids.get(p.seq);
      node.name = p.name;
    }
    node.items.push(it);
  }
  const leaves = (n) => [...n.items, ...[...n.kids.values()].flatMap(leaves)];
  const rows = [];
  const walk = (node, depth) => {
    if (node !== root && node.kids.size === 0 && node.items.length === 1) {
      rows.push({ type: 'item', item: node.items[0], depth });
      return;
    }
    rows.push({ type: 'group', key: node.key, name: node.name, depth, all: leaves(node) });
    if (collapsed.has(node.key)) return;
    [...node.items].sort((a, b) => a.order - b.order).forEach((item) => rows.push({ type: 'item', item, depth: depth + 1 }));
    [...node.kids.values()].sort((a, b) => a.seq - b.seq).forEach((k) => walk(k, depth + 1));
  };
  if (items.length) walk(root, 0);
  return rows;
}

function Logo() {
  return (
    <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7" fill="#0f6cbd" />
      <path d="M16 7v12m0 0l-5-5m5 5l5-5M9 24h14" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </svg>
  );
}

function BigBtn({ icon, label, primary, ...rest }) {
  return (
    <button type="button" className={`big-btn${primary ? ' primary' : ''}`} {...rest}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

function Group({ label, children }) {
  return (
    <div className="group">
      <div className="group-body">{children}</div>
      <div className="group-label">{label}</div>
    </div>
  );
}

function StatusCell({ item, task, existing }) {
  if (!task || task.status === 'canceled') {
    if (existing) return <div className="status"><div className="line muted"><CheckmarkCircle16Regular /><span>已下载</span></div></div>;
    if (task) return <div className="status"><div className="line muted">已取消</div></div>;
    if (item.note) {
      return (
        <div className="status"><div className={`line ${item.disabled ? 'err' : 'warn'}`} title={item.note}>
          <Warning16Filled /><span>{item.note}</span>
        </div></div>
      );
    }
    return <div className="status"><div className="line muted">待下载</div></div>;
  }
  if (task.status === 'queued') return <div className="status"><div className="line muted">排队中…</div></div>;
  if (task.status === 'downloading') {
    const pct = Math.round(task.progress * 100);
    const known = task.total > 0 || task.kind === 'hls';
    return (
      <div className="status">
        <ProgressBar value={known ? task.progress : undefined} thickness="large" />
        <div className="line num">
          <span>{known ? `${pct}%` : fmtSize(task.received)} · {fmtSize(task.speed)}/s{task.kind !== 'hls' && task.usedSegments > 1 ? ` · ${task.usedSegments} 段` : ''}{fmtEta(task) ? ` · ${fmtEta(task)}` : ''}</span>
        </div>
      </div>
    );
  }
  if (task.status === 'merging') return <div className="status"><ProgressBar /><div className="line">正在合并…</div></div>;
  if (task.status === 'done') return <div className="status"><div className="line ok"><CheckmarkCircle16Filled /><span>已完成 · {fmtSize(task.total || task.received)}</span></div></div>;
  return <div className="status"><div className="line err" title={task.error}><ErrorCircle16Filled /><span>{task.error}</span></div></div>;
}

function App() {
  const [dark, setDark] = useState(false);
  const [tab, setTab] = useState('home');
  const [url, setUrl] = useState('');
  const [settings, setSettings] = useState({ dir: '', threads: 8, segments: 'auto', depth: 2, maxPages: 500 });
  const [items, setItems] = useState([]);
  const [selected, setSelected] = useState(() => new Set());
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [tasks, setTasks] = useState({});
  const [existing, setExisting] = useState({});
  const [folder, setFolder] = useState('');
  const [sniff, setSniff] = useState({ running: false, title: '', message: '' });
  const [error, setError] = useState('');
  const [hintFor, setHintFor] = useState('depth');
  const edited = useRef(new Set());       // 用户改过名字的条目
  const autoPicked = useRef(new Set());   // 已经自动勾选过的条目（只自动勾一次）
  const folderEdited = useRef(false);
  const tasksRef = useRef({});
  tasksRef.current = tasks;

  useEffect(() => {
    api.getSettings().then((s) => { setSettings((old) => ({ ...old, ...s })); setDark(Boolean(s.dark)); });
    const offs = [
      api.onItem((it) => {
        setItems((list) => {
          const i = list.findIndex((x) => x.id === it.id);
          if (i < 0) return [...list, it];
          const next = list.slice();
          next[i] = edited.current.has(it.id) ? { ...it, name: list[i].name } : it;
          return next;
        });
        if (it.recommended && !autoPicked.current.has(it.id)) {
          autoPicked.current.add(it.id);
          setSelected((s) => new Set(s).add(it.id));
        }
        if (it.disabled) setSelected((s) => { if (!s.has(it.id)) return s; const n = new Set(s); n.delete(it.id); return n; });
      }),
      api.onRemove((id) => {
        setItems((list) => list.filter((x) => x.id !== id));
        setSelected((s) => { const n = new Set(s); n.delete(id); return n; });
      }),
      api.onState((st) => {
        setSniff(st);
        if (!folderEdited.current && st.folder) setFolder(st.folder);
      }),
      api.onDownloads((list) => setTasks(Object.fromEntries(list.map((t) => [t.id, t])))),
      api.onTheme(setDark),
      api.onSettings && api.onSettings((st) => setSettings((old) => ({ ...old, ...st }))),
    ];
    return () => offs.forEach((off) => off && off());
  }, []);

  // 根据目标文件夹里已有的内容，标出已经下载过的条目
  const doneCount = Object.values(tasks).filter((t) => t.status === 'done').length;
  useEffect(() => {
    if (!items.length) { setExisting({}); return undefined; }
    const timer = setTimeout(async () => {
      const found = await api.findExisting(folder, items.map((x) => ({ id: x.id, key: x.key, name: x.name, ext: x.ext, kind: x.kind, subPath: x.subPath })));
      setExisting(found || {});
      const ids = Object.keys(found || {});
      if (ids.length) setSelected((s) => { const n = new Set(s); ids.forEach((id) => n.delete(id)); return n.size === s.size ? s : n; });
    }, 350);
    return () => clearTimeout(timer);
  }, [items, folder, settings.dir, doneCount]);

  const analyze = useCallback(async (visible) => {
    setError('');
    if (!url.trim()) { setError('请先粘贴网页链接'); return; }
    // 新一次分析：正在下载的任务继续在后台进行，列表换成新页面的内容
    setItems([]);
    setSelected(new Set());
    setCollapsed(new Set());
    setFolder('');
    folderEdited.current = false;
    const r = await api.sniff(url, visible);
    if (r && r.error) setError(r.error);
  }, [url]);

  const isBusy = (x) => tasks[x.id] && ACTIVE.includes(tasks[x.id].status);
  const isDone = (x) => (tasks[x.id] && tasks[x.id].status === 'done') || (existing[x.id] && !isBusy(x));
  const canPick = (x) => !x.disabled && !isBusy(x) && !isDone(x);
  const pickable = items.filter(canPick);
  const chosen = pickable.filter((x) => selected.has(x.id));
  const activeTasks = Object.values(tasks).filter((t) => ACTIVE.includes(t.status));
  const speed = activeTasks.reduce((s, t) => s + (t.speed || 0), 0);
  const selSize = chosen.reduce((s, x) => s + (x.size || 0), 0);
  const downloaded = items.filter(isDone).length;

  const rootName = sniff.folder || sniff.title || '当前页面';
  const rows = useMemo(() => buildRows(items, rootName, collapsed), [items, rootName, collapsed]);

  const start = async (list) => {
    if (!list.length) return;
    setError('');
    const r = await api.download(list.map((x) => ({ id: x.id, url: x.url, key: x.key, kind: x.kind, referer: x.referer, name: x.name, ext: x.ext, subPath: x.subPath })), folder);
    if (r && r.error) setError(r.error);
  };
  const toggle = (id) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const setMany = (ids, on) => setSelected((s) => { const n = new Set(s); ids.forEach((id) => (on ? n.add(id) : n.delete(id))); return n; });
  const toggleCollapse = (key) => setCollapsed((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const rename = (id, name) => { edited.current.add(id); setItems((list) => list.map((x) => (x.id === id ? { ...x, name } : x))); };
  const update = async (patch) => { setSettings((s) => ({ ...s, ...patch })); await api.setSettings(patch); };
  const pickDir = async () => { const d = await api.pickDir(); if (d) setSettings((s) => ({ ...s, dir: d })); };

  const allChecked = pickable.length > 0 && pickable.every((x) => selected.has(x.id));
  const someChecked = chosen.length > 0;
  const segLabel = settings.segments === 'auto' ? '自动' : `${settings.segments} 段`;
  const depthLabel = (d) => (d === 0 ? '仅当前页面' : `${d} 层`);

  const renderGroup = (row) => {
    const can = row.all.filter(canPick);
    const on = can.filter((x) => selected.has(x.id)).length;
    const done = row.all.filter(isDone).length;
    const size = row.all.reduce((s, x) => s + (x.size || 0), 0);
    const open = !collapsed.has(row.key);
    return (
      <TableRow key={`g-${row.key}`} className="group-row">
        <TableCell className="c-check">
          <Checkbox aria-label={`选择 ${row.name} 下的全部内容`} disabled={!can.length}
            checked={can.length && on === can.length ? true : on > 0 ? 'mixed' : false}
            onChange={() => setMany(can.map((x) => x.id), on !== can.length)} />
        </TableCell>
        <TableCell colSpan={3}>
          <div className="group-name" style={{ paddingLeft: row.depth * 22 }}>
            <button type="button" className="twisty" aria-label={open ? '折叠' : '展开'} aria-expanded={open} onClick={() => toggleCollapse(row.key)}>
              {open ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
            </button>
            <Folder16Regular className="muted" />
            <span className="gname" title={row.name}>{row.name}</span>
            <span className="muted gcount">{row.all.length} 项</span>
          </div>
        </TableCell>
        <TableCell className="c-size num muted">{size ? fmtSize(size) : ''}</TableCell>
        <TableCell className="c-status"><div className="status"><div className="line muted">
          {can.length ? `已选 ${on} / ${can.length}` : ''}{can.length && done ? ' · ' : ''}{done ? (done === row.all.length ? '全部已下载' : `已下载 ${done}`) : ''}
        </div></div></TableCell>
        <TableCell className="c-act" />
      </TableRow>
    );
  };

  const renderItem = (row) => {
    const it = row.item;
    const task = tasks[it.id];
    const busy = isBusy(it);
    const done = isDone(it);
    const donePath = task && task.status === 'done' ? task.dest : existing[it.id];
    return (
      <TableRow key={it.id} className={done && !(task && task.status === 'done') ? 'row-existing' : undefined}>
        <TableCell className="c-check">
          <Checkbox aria-label={`选择 ${it.name}`} disabled={!canPick(it)} checked={canPick(it) && selected.has(it.id)} onChange={() => toggle(it.id)} />
        </TableCell>
        <TableCell>
          <div className="name-cell" style={{ paddingLeft: row.depth * 22 + 22 }}>
            <Input className="name-input" size="small" appearance="filled-lighter" value={it.name} disabled={busy || done}
              aria-label="文件名" onChange={(e, d) => rename(it.id, d.value)} />
            <span className="ext">{donePath ? (donePath.match(/\.[^.\\/]+$/) || [it.ext])[0] : it.ext}</span>
          </div>
        </TableCell>
        <TableCell className="c-type">
          <div className="type">
            {it.mediaType === 'audio' ? <MusicNote220Regular /> : <Video20Regular />}
            <span>{it.mediaType === 'audio' ? '音频' : '视频'}<span className="muted"> · {it.kind === 'hls' ? 'HLS' : it.ext.slice(1).toUpperCase()}</span></span>
          </div>
        </TableCell>
        <TableCell className="c-q num">{[it.quality, fmtDur(it.duration)].filter(Boolean).join(' · ') || <span className="muted">—</span>}</TableCell>
        <TableCell className="c-size num">{it.size ? `${it.sizeEstimated ? '约 ' : ''}${fmtSize(it.size)}` : <span className="muted">未知</span>}</TableCell>
        <TableCell className="c-status"><StatusCell item={it} task={task} existing={existing[it.id]} /></TableCell>
        <TableCell className="c-act">
          {busy && (
            <Tooltip content="停止" relationship="label">
              <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} onClick={() => api.cancel(it.id)} />
            </Tooltip>
          )}
          {done && (
            <Tooltip content="在文件夹中显示" relationship="label">
              <Button size="small" appearance="subtle" icon={<FolderOpen16Regular />} onClick={() => api.showItem(donePath)} />
            </Tooltip>
          )}
          {task && !busy && ['error', 'canceled'].includes(task.status) && !existing[it.id] && (
            <Tooltip content="重试" relationship="label">
              <Button size="small" appearance="subtle" icon={<ArrowClockwise16Regular />} onClick={() => start([it])} />
            </Tooltip>
          )}
        </TableCell>
      </TableRow>
    );
  };

  return (
    <FluentProvider theme={dark ? webDarkTheme : webLightTheme} style={{ height: '100%', background: 'transparent' }}>
      <div className={`app ${dark ? 'dark' : 'light'}`}>
        <div className="titlebar">
          <Logo />
          <span className="appname">MediaGrab</span>
          <span className="doc">{sniff.title ? `${sniff.title} - MediaGrab` : '媒体下载器'}</span>
        </div>

        <div className="tabs">
          <TabList size="small" selectedValue={tab} onTabSelect={(e, d) => setTab(d.value)}>
            <Tab value="home">开始</Tab>
            <Tab value="settings">设置</Tab>
          </TabList>
        </div>

        {tab === 'home' ? (
          <div className="ribbon" role="toolbar" aria-label="开始">
            <Group label="页面">
              <Tooltip content={`打开页面并自动点开列表里的条目（当前设置：${depthLabel(settings.depth)}），找出其中的音视频`} relationship="description">
                <BigBtn primary icon={<Search24Regular />} label="分析页面" disabled={sniff.running} onClick={() => analyze(false)} />
              </Tooltip>
              <Tooltip content="打开浏览窗口，手动登录或点击播放；软件会在后台记录出现的音视频" relationship="description">
                <BigBtn icon={<Window24Regular />} label="手动浏览" disabled={sniff.running} onClick={() => analyze(true)} />
              </Tooltip>
              <BigBtn icon={<Stop24Regular />} label="停止分析" disabled={!sniff.running} onClick={() => api.stopSniff()} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="选择">
              <BigBtn icon={<SelectAllOn24Regular />} label="全选" disabled={!pickable.length} onClick={() => setMany(pickable.map((x) => x.id), true)} />
              <BigBtn icon={<SelectAllOff24Regular />} label="全不选" disabled={!someChecked} onClick={() => setSelected(new Set())} />
              <BigBtn icon={<ArrowSwap24Regular />} label="反选" disabled={!pickable.length} onClick={() => setSelected(new Set(pickable.filter((x) => !selected.has(x.id)).map((x) => x.id)))} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="下载">
              <BigBtn primary icon={<ArrowDownload24Filled />} label={`下载所选${chosen.length ? ` (${chosen.length})` : ''}`} disabled={!chosen.length} onClick={() => start(chosen)} />
              <BigBtn icon={<ArrowDownload24Regular />} label="全部下载" disabled={!pickable.length} onClick={() => start(pickable)} />
              <BigBtn icon={<DismissCircle24Regular />} label="全部停止" disabled={!activeTasks.length} onClick={() => api.cancelAll()} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="文件">
              <BigBtn icon={<FolderOpen24Regular />} label="打开文件夹" onClick={() => api.openDir(folder)} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="窗口">
              <Tooltip content="再开一个窗口，同时分析和下载另一个页面；各窗口互不影响，登录状态共享" relationship="description">
                <BigBtn icon={<WindowNew24Regular />} label="新建窗口" onClick={() => api.newWindow()} />
              </Tooltip>
            </Group>
          </div>
        ) : (
          <div className="ribbon" role="toolbar" aria-label="设置">
            <Group label="页面分析">
              <div className="setting wide">
                <div className="setting-row">
                  <span className="lbl">跟进层数</span>
                  <Dropdown size="small" style={{ minWidth: 118 }} aria-label="跟进层数"
                    value={depthLabel(settings.depth)} selectedOptions={[String(settings.depth)]}
                    onOptionSelect={(e, d) => { setHintFor('depth'); update({ depth: Number(d.optionValue) }); }}>
                    {advice.DEPTH_CHOICES.map((n) => (
                      <Option key={n} value={String(n)} text={depthLabel(n)}>{depthLabel(n)}{n === advice.RECOMMENDED_DEPTH ? '（推荐）' : ''}</Option>
                    ))}
                  </Dropdown>
                  <span className="lbl">最多页面</span>
                  <Dropdown size="small" style={{ minWidth: 100 }} aria-label="最多页面"
                    value={`${settings.maxPages} 页`} selectedOptions={[String(settings.maxPages)]}
                    onOptionSelect={(e, d) => { setHintFor('pages'); update({ maxPages: Number(d.optionValue) }); }}>
                    {advice.MAX_PAGES_CHOICES.map((n) => (
                      <Option key={n} value={String(n)} text={`${n} 页`}>{n} 页{n === advice.RECOMMENDED_MAX_PAGES ? '（推荐）' : ''}</Option>
                    ))}
                  </Dropdown>
                </div>
                <div className="hint">{hintFor === 'pages' ? advice.maxPagesHint(settings.maxPages) : advice.depthHint(settings.depth)}</div>
              </div>
            </Group>
            <div className="ribbon-sep" />
            <Group label="并行下载">
              <div className="setting">
                <div className="setting-row">
                  <span className="lbl">线程数</span>
                  <Slider min={1} max={32} value={settings.threads} style={{ flex: 1, minWidth: 0 }}
                    aria-label="线程数" onChange={(e, d) => update({ threads: d.value })} />
                  <span className="val num">{settings.threads}</span>
                  <Button size="small" disabled={settings.threads === advice.RECOMMENDED_THREADS}
                    onClick={() => update({ threads: advice.RECOMMENDED_THREADS })}>推荐值</Button>
                </div>
                <div className="hint">{advice.threadHint(settings.threads)}</div>
              </div>
            </Group>
            <div className="ribbon-sep" />
            <Group label="大文件分段">
              <div className="setting">
                <div className="setting-row">
                  <span className="lbl">分段数</span>
                  <Dropdown size="small" style={{ minWidth: 130 }} aria-label="分段数"
                    value={segLabel} selectedOptions={[String(settings.segments)]}
                    onOptionSelect={(e, d) => update({ segments: d.optionValue === 'auto' ? 'auto' : Number(d.optionValue) })}>
                    <Option value="auto" text="自动">自动（推荐）</Option>
                    {advice.SEGMENT_CHOICES.map((n) => (
                      <Option key={n} value={String(n)} text={`${n} 段`}>{n === 1 ? '1 段（不分段）' : `${n} 段`}</Option>
                    ))}
                  </Dropdown>
                  <Button size="small" disabled={settings.segments === 'auto'} onClick={() => update({ segments: 'auto' })}>推荐值</Button>
                </div>
                <div className="hint">{advice.segmentHint(settings.segments)}</div>
              </div>
            </Group>
          </div>
        )}

        <div className="address">
          <Input className="url" contentBefore={<Globe20Regular />} placeholder="粘贴网页链接，按回车分析页面上的音视频"
            value={url} onChange={(e, d) => setUrl(d.value)} aria-label="网页链接"
            onKeyDown={(e) => { if (e.key === 'Enter' && !sniff.running) analyze(false); }} />
          <div className="save">
            <span className="lbl">保存到</span>
            <Tooltip content={settings.dir || ''} relationship="description">
              <Input className="path" readOnly value={settings.dir} aria-label="保存位置" />
            </Tooltip>
            <Button onClick={pickDir}>更改…</Button>
            <span className="lbl">\</span>
            <Tooltip content="按页面标题自动建立的文件夹，可以修改；留空则直接存到保存位置" relationship="description">
              <Input className="folder" contentBefore={<Folder20Regular />} placeholder="文件夹（自动）" value={folder} aria-label="文件夹名"
                onChange={(e, d) => { folderEdited.current = true; setFolder(d.value); }} />
            </Tooltip>
          </div>
        </div>

        <div className="content">
          {items.length === 0 ? (
            <div className="empty">
              <ArrowDownload48Regular />
              <h2>{sniff.running ? '正在分析页面…' : '还没有内容'}</h2>
              {!sniff.running && (
                <ol>
                  <li><b>1</b>　把网页链接粘贴到上方地址栏，点击 <b>分析页面</b></li>
                  <li><b>2</b>　如果是列表页，软件会自动点开每个条目，按页面层级列出音视频</li>
                  <li><b>3</b>　整组或逐个勾选，点击 <b>下载所选</b>；已下载过的会变灰并跳过</li>
                  <li className="muted">需要登录或手动点击播放的页面，请用“手动浏览”</li>
                </ol>
              )}
            </div>
          ) : (
            <Table size="small" aria-label="识别到的音视频">
              <TableHeader>
                <TableRow>
                  <TableHeaderCell className="c-check">
                    <Checkbox aria-label="全选" disabled={!pickable.length} checked={allChecked ? true : someChecked ? 'mixed' : false}
                      onChange={() => setMany(pickable.map((x) => x.id), !allChecked)} />
                  </TableHeaderCell>
                  <TableHeaderCell>名称</TableHeaderCell>
                  <TableHeaderCell className="c-type">类型</TableHeaderCell>
                  <TableHeaderCell className="c-q">清晰度 / 时长</TableHeaderCell>
                  <TableHeaderCell className="c-size">大小</TableHeaderCell>
                  <TableHeaderCell className="c-status">状态</TableHeaderCell>
                  <TableHeaderCell className="c-act" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (row.type === 'group' ? renderGroup(row) : renderItem(row)))}
              </TableBody>
            </Table>
          )}
        </div>

        <div className="statusbar" role="status">
          <span>共 {items.length} 项 · 已选 {chosen.length} 项{selSize ? ` · ${fmtSize(selSize)}` : ''}{downloaded ? ` · 已下载 ${downloaded} 项` : ''}</span>
          <span className="mid">
            {sniff.running && <Spinner size="extra-tiny" />}
            <span style={error ? { color: 'var(--colorPaletteRedForeground1)' } : undefined}>
              {error || sniff.message || (sniff.running ? '正在识别音视频…' : '')}
            </span>
          </span>
          <span className="right">
            {activeTasks.length > 0 && <span>正在下载 {activeTasks.length} 项 · {fmtSize(speed)}/s</span>}
            <span>跟进 {depthLabel(settings.depth)}</span>
            <span>线程 {settings.threads}</span>
            <span>分段 {segLabel}</span>
          </span>
        </div>
      </div>
    </FluentProvider>
  );
}

createRoot(document.getElementById('root')).render(<App />);
