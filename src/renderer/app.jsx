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
  CheckmarkCircle16Filled, ErrorCircle16Filled, Warning16Filled, FolderOpen16Regular,
  ArrowDownload24Filled, DismissCircle24Regular,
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

function StatusCell({ item, task }) {
  if (!task) {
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
  if (task.status === 'canceled') return <div className="status"><div className="line muted">已取消</div></div>;
  return <div className="status"><div className="line err" title={task.error}><ErrorCircle16Filled /><span>{task.error}</span></div></div>;
}

function App() {
  const [dark, setDark] = useState(false);
  const [tab, setTab] = useState('home');
  const [url, setUrl] = useState('');
  const [settings, setSettings] = useState({ dir: '', threads: 8, segments: 'auto' });
  const [items, setItems] = useState([]);
  const [selected, setSelected] = useState(() => new Set());
  const [tasks, setTasks] = useState({});
  const [sniff, setSniff] = useState({ running: false, title: '', message: '' });
  const [error, setError] = useState('');
  const edited = useRef(new Set());
  const tasksRef = useRef({});
  tasksRef.current = tasks;

  useEffect(() => {
    api.getSettings().then((s) => { setSettings(s); setDark(Boolean(s.dark)); });
    const offs = [
      api.onItem((it) => {
        setItems((list) => {
          const i = list.findIndex((x) => x.id === it.id);
          if (i < 0) {
            if (!it.disabled) setSelected((s) => new Set(s).add(it.id));
            return [...list, it];
          }
          const next = list.slice();
          next[i] = edited.current.has(it.id) ? { ...it, name: list[i].name } : it;
          if (it.disabled) setSelected((s) => { const n = new Set(s); n.delete(it.id); return n; });
          return next;
        });
      }),
      api.onRemove((id) => {
        setItems((list) => list.filter((x) => x.id !== id));
        setSelected((s) => { const n = new Set(s); n.delete(id); return n; });
      }),
      api.onState(setSniff),
      api.onDownloads((list) => setTasks(Object.fromEntries(list.map((t) => [t.id, t])))),
      api.onTheme(setDark),
    ];
    return () => offs.forEach((off) => off && off());
  }, []);

  const analyze = useCallback(async (visible) => {
    setError('');
    if (!url.trim()) { setError('请先粘贴网页链接'); return; }
    // 新一次分析：保留正在下载或已完成的条目，清掉其余
    const keep = (x) => tasksRef.current[x.id] && tasksRef.current[x.id].status !== 'canceled';
    setItems((list) => list.filter(keep));
    setSelected(new Set());
    const r = await api.sniff(url, visible);
    if (r && r.error) setError(r.error);
  }, [url]);

  const selectable = useMemo(() => items.filter((x) => !x.disabled), [items]);
  const canStart = (x) => !x.disabled && !(tasks[x.id] && (ACTIVE.includes(tasks[x.id].status) || tasks[x.id].status === 'done'));
  const chosen = items.filter((x) => selected.has(x.id) && canStart(x));
  const allStartable = items.filter(canStart);
  const activeTasks = Object.values(tasks).filter((t) => ACTIVE.includes(t.status));
  const speed = activeTasks.reduce((s, t) => s + (t.speed || 0), 0);
  const selSize = items.filter((x) => selected.has(x.id)).reduce((s, x) => s + (x.size || 0), 0);

  const start = async (list) => {
    if (!list.length) return;
    setError('');
    const r = await api.download(list.map((x) => ({ id: x.id, url: x.url, kind: x.kind, referer: x.referer, name: x.name, ext: x.ext })));
    if (r && r.error) setError(r.error);
  };
  const toggle = (id) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const rename = (id, name) => { edited.current.add(id); setItems((list) => list.map((x) => (x.id === id ? { ...x, name } : x))); };
  const update = async (patch) => { setSettings((s) => ({ ...s, ...patch })); await api.setSettings(patch); };
  const pickDir = async () => { const d = await api.pickDir(); if (d) setSettings((s) => ({ ...s, dir: d })); };

  const allChecked = selectable.length > 0 && selectable.every((x) => selected.has(x.id));
  const someChecked = selectable.some((x) => selected.has(x.id));
  const segLabel = settings.segments === 'auto' ? '自动' : `${settings.segments} 段`;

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
            <Tab value="settings">下载设置</Tab>
          </TabList>
        </div>

        {tab === 'home' ? (
          <div className="ribbon" role="toolbar" aria-label="开始">
            <Group label="页面">
              <BigBtn primary icon={<Search24Regular />} label="分析页面" disabled={sniff.running} onClick={() => analyze(false)} />
              <Tooltip content="打开浏览窗口，手动登录或点击播放；软件会在后台记录出现的音视频" relationship="description">
                <BigBtn icon={<Window24Regular />} label="手动浏览" disabled={sniff.running} onClick={() => analyze(true)} />
              </Tooltip>
              <BigBtn icon={<Stop24Regular />} label="停止分析" disabled={!sniff.running} onClick={() => api.stopSniff()} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="选择">
              <BigBtn icon={<SelectAllOn24Regular />} label="全选" disabled={!selectable.length} onClick={() => setSelected(new Set(selectable.map((x) => x.id)))} />
              <BigBtn icon={<SelectAllOff24Regular />} label="全不选" disabled={!someChecked} onClick={() => setSelected(new Set())} />
              <BigBtn icon={<ArrowSwap24Regular />} label="反选" disabled={!selectable.length} onClick={() => setSelected(new Set(selectable.filter((x) => !selected.has(x.id)).map((x) => x.id)))} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="下载">
              <BigBtn primary icon={<ArrowDownload24Filled />} label={`下载所选${chosen.length ? ` (${chosen.length})` : ''}`} disabled={!chosen.length} onClick={() => start(chosen)} />
              <BigBtn icon={<ArrowDownload24Regular />} label="全部下载" disabled={!allStartable.length} onClick={() => start(allStartable)} />
              <BigBtn icon={<DismissCircle24Regular />} label="全部停止" disabled={!activeTasks.length} onClick={() => api.cancelAll()} />
            </Group>
            <div className="ribbon-sep" />
            <Group label="文件">
              <BigBtn icon={<FolderOpen24Regular />} label="打开文件夹" onClick={() => api.openDir()} />
            </Group>
          </div>
        ) : (
          <div className="ribbon" role="toolbar" aria-label="下载设置">
            <Group label="并行下载">
              <div className="setting">
                <div className="setting-row">
                  <span className="lbl">线程数</span>
                  <Slider min={1} max={32} value={settings.threads} style={{ flex: 1 }}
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
                  <li><b>2</b>　勾选想要的音视频，名称可以直接修改</li>
                  <li><b>3</b>　点击 <b>下载所选</b> 或 <b>全部下载</b></li>
                  <li className="muted">需要登录或手动点击播放的页面，请用“手动浏览”</li>
                </ol>
              )}
            </div>
          ) : (
            <Table size="small" aria-label="识别到的音视频">
              <TableHeader>
                <TableRow>
                  <TableHeaderCell className="c-check">
                    <Checkbox aria-label="全选" checked={allChecked ? true : someChecked ? 'mixed' : false}
                      onChange={() => setSelected(allChecked ? new Set() : new Set(selectable.map((x) => x.id)))} />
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
                {items.map((it) => {
                  const task = tasks[it.id];
                  const busy = task && ACTIVE.includes(task.status);
                  const locked = busy || (task && task.status === 'done');
                  return (
                    <TableRow key={it.id}>
                      <TableCell className="c-check">
                        <Checkbox aria-label={`选择 ${it.name}`} disabled={it.disabled} checked={selected.has(it.id)} onChange={() => toggle(it.id)} />
                      </TableCell>
                      <TableCell>
                        <div className="name-cell">
                          <Input className="name-input" size="small" appearance="filled-lighter" value={it.name} disabled={locked}
                            aria-label="文件名" onChange={(e, d) => rename(it.id, d.value)} />
                          <span className="ext">{task && task.status === 'done' ? (task.dest.match(/\.[^.\\/]+$/) || [it.ext])[0] : it.ext}</span>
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
                      <TableCell className="c-status"><StatusCell item={it} task={task} /></TableCell>
                      <TableCell className="c-act">
                        {busy && (
                          <Tooltip content="停止" relationship="label">
                            <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} onClick={() => api.cancel(it.id)} />
                          </Tooltip>
                        )}
                        {task && task.status === 'done' && (
                          <Tooltip content="在文件夹中显示" relationship="label">
                            <Button size="small" appearance="subtle" icon={<FolderOpen16Regular />} onClick={() => api.showItem(task.dest)} />
                          </Tooltip>
                        )}
                        {task && ['error', 'canceled'].includes(task.status) && (
                          <Tooltip content="重试" relationship="label">
                            <Button size="small" appearance="subtle" icon={<ArrowClockwise16Regular />} onClick={() => start([it])} />
                          </Tooltip>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>

        <div className="statusbar" role="status">
          <span>共 {items.length} 项 · 已选 {items.filter((x) => selected.has(x.id)).length} 项{selSize ? ` · ${fmtSize(selSize)}` : ''}</span>
          <span className="mid">
            {sniff.running && <Spinner size="extra-tiny" />}
            <span style={error ? { color: 'var(--colorPaletteRedForeground1)' } : undefined}>
              {error || sniff.message || (sniff.running ? '正在识别音视频…' : '')}
            </span>
          </span>
          <span className="right">
            {activeTasks.length > 0 && <span>正在下载 {activeTasks.length} 项 · {fmtSize(speed)}/s</span>}
            <span>线程 {settings.threads}</span>
            <span>分段 {segLabel}</span>
          </span>
        </div>
      </div>
    </FluentProvider>
  );
}

createRoot(document.getElementById('root')).render(<App />);
