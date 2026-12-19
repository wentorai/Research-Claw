import { useEffect, useState } from 'react';
import { App, Button, Checkbox, Flex, Input, List, Pagination, Popconfirm, Select, Switch, Spin, Typography, Badge, Grid } from 'antd';
import { useTranslation } from 'react-i18next';
import { useGatewayStore } from '../../stores/gateway';

import { ExperimentOutlined, TeamOutlined, BookOutlined, FormOutlined, FileSearchOutlined, PlusOutlined, LinkOutlined, PoweroffOutlined } from '@ant-design/icons';
import { MAIN_SESSION_KEY, useSessionsStore } from '../../stores/sessions';
import { useLabStore } from '../../stores/lab';

interface Note { id:string; author:string; title:string; project:string; text:string; created:number; readers:string[] }
interface Status {
  enabled:boolean; host:boolean; connected:boolean; id?:string; name?:string; ip?:string; local?:string;
  accept:boolean; agentAccess:boolean; addresses:string[];
  members:{id:string; name:string; online:boolean; accept:boolean}[];
  jobs:{id:string; target:string; question:string; state:string; sources:Note[]}[];
}
const empty = {notes:[] as Note[],count:0};

export default function LabWorkspace() {
  const client = useGatewayStore(s=>s.client);
  const {i18n} = useTranslation();
  const {message} = App.useApp();
  const tr = (zh:string,en:string) => i18n?.language?.startsWith('zh') ? zh : en;
  const [status,setStatus] = useState<Status>();
  const [section,setSection] = useState('create');
  const compact = !Grid.useBreakpoint().md;
  const back = <Button onClick={() => {
    useSessionsStore.getState().switchSession(MAIN_SESSION_KEY);
    useLabStore.getState().setOpen(false);
  }}>{tr('返回普通会话','Return to chat')}</Button>;
  const [busy,setBusy] = useState(false);
  const [name,setName] = useState('');
  const [ip,setIP] = useState<string>();
  const [code,setCode] = useState('');
  const [invite,setInvite] = useState('');
  const [query,setQuery] = useState('');
  const [mine,setMine] = useState(false);
  const [page,setPage] = useState(1);
  const [result,setResult] = useState(empty);
  const [title,setTitle] = useState('');
  const [text,setText] = useState('');
  const [project,setProject] = useState('');
  const [readers,setReaders] = useState<string[]>([]);
  const [question,setQuestion] = useState('');
  const [targets,setTargets] = useState<string[]>([]);
  const lab = tr('实验室协作','Lab collaboration');
  useEffect(()=>{
    if (!client || busy) return;
    let active = true;
    const refresh = () => client.request<Status>('rc.lab.status').then(s=>{
      if (active) setStatus(s);
    }).catch(()=>{ if(active) setStatus(undefined); });
    void refresh();
    const timer = setInterval(refresh,5000);
    return ()=>{active=false;clearInterval(timer);};
  },[client,busy]);

  if (!status || !client) return <Flex align="center" gap={12} style={{padding:12}}>
    <strong>{lab}</strong>{back}<Spin size="small"/>
  </Flex>;
  const s = status;
  const members = s.members.filter(m=>m.id!==s.id);
  const options = members.map(m=>({label:m.name,value:m.id}));
  const author = (id:string) => s.members.find(m=>m.id===id)?.name ?? tr('已退出成员','Former member');
  const reset = () => {
    setSection('create'); setIP(undefined); setCode(''); setInvite(''); setResult(empty); setQuery('');
    setText(''); setTitle(''); setReaders([]); setProject(''); setQuestion(''); setTargets([]);
    setPage(1); setMine(false);
  };
  async function run(action:string, fields:Record<string,unknown> = {}) {
    setBusy(true);
    try {
      const data = await client!.request<{code:string;notes:Note[];count:number}>('rc.lab.manage',{action,...fields});
      if (action==='invite') setInvite(data.code);
      if (action==='search') setResult(data);
      if (action==='publish') {setTitle('');setText('');setProject('');setReaders([]);}
      if (action==='withdraw' || action==='publish') {
        setSection('memory'); setQuery(''); setPage(1); setMine(false); setResult(empty);
        setResult(await client!.request<typeof empty>('rc.lab.manage',{action:'search'}));
      }
      if (action==='ask') setQuestion('');
      if (action==='off' || action==='leave') reset();
      if (action==='on' || action==='create' || action==='join') setSection('members');
      if (action==='join') setCode('');
      setStatus(await client!.request<Status>('rc.lab.status'));
    } catch {
      message.error(tr('实验室操作未完成','Lab request unsuccessful'));
    } finally {setBusy(false);}
  }
  const local = ip ?? (s.local && s.addresses.includes(s.local) ? s.local :
    s.addresses.length === 1 ? s.addresses[0] : undefined);
  const joining = section === 'join';
  const setup = <Flex vertical gap={20} style={{maxWidth:520}}>
    {!s.id && <Flex vertical gap={6}>
      <label htmlFor="lab-name">{tr('公开昵称','Public name')}</label>
      <Input id="lab-name" value={name} maxLength={32} onChange={e=>setName(e.target.value)}/>
    </Flex>}
    <Flex vertical gap={6}>
      <label htmlFor="lab-ip">{tr('本机局域网地址','Local network address')}</label>
      <Select id="lab-ip" placeholder={tr('选择网卡地址','Select an address')}
        value={local} options={s.addresses.map(value=>({value}))} onChange={setIP}/>
    </Flex>
    {!s.id && joining && <Flex vertical gap={6}>
      <label htmlFor="lab-code">{tr('一次性邀请','One-time invitation')}</label>
      <Input.TextArea id="lab-code" rows={4} value={code} onChange={e=>setCode(e.target.value)}/>
    </Flex>}
    <div>
      <Button type="primary" loading={busy}
        disabled={!local || (!s.id && (!name.trim() || (joining && !code.trim())))}
        onClick={()=>s.id ? run('on',{ip:local}) : joining ? run('join',{name,code,ip:local}) : run('create',{name,ip:local})}>
        {s.id ? tr('开启协作','Enable collaboration') : joining ? tr('加入并开启协作','Join and enable') : tr('创建并开启实验室','Create and enable lab')}
      </Button>
    </div>
  </Flex>;
  const leave = s.id && !s.host && <Popconfirm title={tr('退出后本机将移除成员凭据，已发布内容保留。','Remove local credentials and leave? Published notes remain.')} onConfirm={()=>run('leave')}>
    <Button danger type="text">{tr('退出实验室','Leave lab')}</Button></Popconfirm>;
  const roster = <Flex vertical gap={10}>
    <Flex justify="space-between" align="center" gap={16}>
      <Flex vertical>
        <Typography.Text>{tr('允许科研龙虾在普通会话中检索实验室','Allow lab search in regular chats')}</Typography.Text>
        <Typography.Text type="secondary">
          {tr('成员昵称和资料摘录会进入聊天记录并交给当前模型，可能使用云端服务。','Member names and excerpts enter chat history and may be sent to a cloud model.')}
        </Typography.Text>
      </Flex>
      <Switch aria-label={tr('自主检索','Agent search')} checked={s.agentAccess} disabled={busy}
        onChange={value=>run('agentAccess',{value})}/>
    </Flex>
    <Flex justify="space-between">
      {tr('接受对已分享资料的检索请求','Accept searches of my shared sources')}
      <Switch checked={s.accept} disabled={busy} onChange={value=>run('accept',{value})}/>
    </Flex>
    <List dataSource={s.members} renderItem={m=><List.Item extra={s.host && m.id!==s.id &&
      <Popconfirm title={tr('移除此成员？','Remove member?')} onConfirm={()=>run('remove',{id:m.id})}>
        <Button type="link" danger>{tr('移除','Remove')}</Button></Popconfirm>}>
      <Flex gap={12}><b>{m.name}</b>{m.online ? tr('在线','Online') : tr('离线','Offline')}</Flex>
    </List.Item>}/>
    {s.host && <Button loading={busy} onClick={()=>run('invite')}>{tr('生成一次性邀请（10 分钟）','Generate one-time invitation (10 min)')}</Button>}
    {invite && <Typography.Paragraph copyable={{text:invite}}>{invite.slice(0,32)}…</Typography.Paragraph>}
  </Flex>;
  const note = (n:Note) => <div key={n.id} style={{overflowWrap:'anywhere'}}>
    <b>{n.title}</b>
    <div><Typography.Text type="secondary">{[author(n.author),n.project,new Date(n.created).toLocaleDateString(),
      n.readers.length ? n.readers.map(author).join(', ') : tr('全体成员','All members')].filter(Boolean).join(' · ')}</Typography.Text></div>
    <div style={{whiteSpace:'pre-wrap'}}>{n.text}</div>
  </div>;
  const search = (p=1) => {setPage(p);return run('search',{query,mine,offset:(p-1)*12});};
  const memory = <Flex vertical gap={10}>
    <Input.Search allowClear placeholder={tr('标题、正文或项目','Title, text or project')} value={query}
      onChange={e=>setQuery(e.target.value)} onSearch={()=>search()} loading={busy} enterButton={tr('检索','Search')}/>
    <Checkbox checked={mine} onChange={e=>setMine(e.target.checked)}>{tr('仅我的分享','My contributions only')}</Checkbox>
    <List dataSource={result.notes} renderItem={n=><List.Item extra={(s.host || n.author===s.id) &&
      <Popconfirm title={tr('撤回这条记忆？','Withdraw this note?')} onConfirm={()=>run('withdraw',{id:n.id})}>
        <Button type="link" danger>{tr('撤回','Withdraw')}</Button></Popconfirm>}>{note(n)}</List.Item>}/>
    <Pagination current={page} pageSize={12} total={result.count} hideOnSinglePage showSizeChanger={false} onChange={search}/>
  </Flex>;
  const audience = readers.length ? readers.map(author).join(', ') : tr('实验室全体成员','Everyone in the lab');
  const publish = <Flex vertical gap={12}>
    <Input placeholder={tr('标题','Title')} value={title} maxLength={120} onChange={e=>setTitle(e.target.value)}/>
    <Input.TextArea placeholder={tr('只填写要分享的内容','Enter only what you intend to share')} maxLength={3000} rows={6}
      value={text} onChange={e=>setText(e.target.value)}/>
    <Input placeholder={tr('项目（可选，需指定成员）','Project (optional, select members)')} value={project} maxLength={48} onChange={e=>setProject(e.target.value)}/>
    <Select mode="multiple" placeholder={audience} options={options} value={readers} onChange={setReaders}/>
    <Popconfirm title={tr('发布给 ','Publish to ')+audience} description={<div style={{maxWidth:320,maxHeight:200,overflow:'auto',whiteSpace:'pre-wrap'}}>{title}{'\n'}{text}</div>}
      onConfirm={()=>run('publish',{title,text,project,readers})}>
      <Button type="primary" loading={busy} disabled={!title.trim() || !text.trim() || (!!project && !readers.length)}>{tr('发布记忆','Publish note')}</Button>
    </Popconfirm>
  </Flex>;
  const ask = <Flex vertical gap={12}>
    <Select mode="multiple" maxCount={3} placeholder={tr('选择最多 3 位在线协作者','Select up to 3 online contributors')}
      value={targets} onChange={setTargets} options={options.filter(o=>members.some(m=>m.id===o.value && m.accept))}/>
    <Input.TextArea rows={3} maxLength={500} placeholder={tr('向对方的科研龙虾查找相关文献与经验','Find sources and experience shared by these agents')}
      value={question} onChange={e=>setQuestion(e.target.value)}/>
    <Button type="primary" loading={busy} disabled={!targets.length || !question.trim()}
      onClick={()=>run('ask',{targets,question})}>{tr('发送检索请求','Request sources')}</Button>
    {s.jobs.map(j=><div key={j.id}>
      <b>{author(j.target)} · {j.question}</b>
      {j.state==='pending' ? <Button type="link" onClick={()=>run('cancel',{id:j.id})}>{tr('取消','Cancel')}</Button> :
        j.state==='expired' ? tr(' 已超时',' Timed out') : j.sources.length ? j.sources.map(note) : tr(' 暂无匹配来源',' No matching sources')}
    </div>)}
  </Flex>;
  const items = s.enabled ? [
    {key:'members', label:tr('实验室成员','Members'), icon:<TeamOutlined/>, body:roster},
    {key:'memory', label:tr('共享记忆','Shared notes'), icon:<BookOutlined/>, body:memory},
    {key:'publish', label:tr('发布记忆','Publish note'), icon:<FormOutlined/>, body:publish},
    {key:'ask', label:tr('多机检索','Multi-agent search'), icon:<FileSearchOutlined/>, body:ask},
  ] : s.id ? [
    {key:'resume',label:tr('开启协作','Enable collaboration'), icon:<PoweroffOutlined/>,body:setup},
  ] : [
    {key:'create',label:tr('创建实验室','Create lab'),icon:<PlusOutlined/>,body:setup},
    {key:'join',label:tr('加入实验室','Join lab'),icon:<LinkOutlined/>,body:setup},
  ];
  const current = items.find(item=>item.key===section) ?? items[0];
  const online = s.members.filter(m=>m.online).length;
  const border = '1px solid var(--border)';
  return <Flex vertical style={{height:'100%',minHeight:0,minWidth:0}}>
    <Flex align="center" gap={12} wrap style={{padding:12,borderBottom:border}}>
      <Typography.Text strong><ExperimentOutlined /> {lab}</Typography.Text>
      {back}
      <Flex align="center" gap={10} style={{marginInlineStart:'auto'}}>
        <Badge status={s.connected ? 'success' : s.enabled ? 'warning' : 'default'}
          text={s.connected ? tr('已连接','Connected') : s.enabled ? tr('未连接','Disconnected') : tr('未开启','Off')}/>
        {s.id && <Switch aria-label={lab} checked={s.enabled} disabled={busy || (!s.enabled && !local)}
          onChange={v=>v ? run('on',{ip:local}) : run('off')}/>}
      </Flex>
    </Flex>
    <Flex vertical={compact} style={{flex:1,minHeight:0}}>
      <Flex vertical={!compact} gap={6} style={{
        width:compact ? '100%' : 200, flexShrink:0, padding:12, overflow:'auto',
        borderRight:compact ? undefined : border, borderBottom:compact ? border : undefined,
      }}>
        {!compact && <Typography.Text strong style={{padding:'4px 10px 10px'}}>
          {s.name ?? tr('我的实验室','My lab')}
        </Typography.Text>}
        {items.map(item=><Button key={item.key} icon={item.icon}
          aria-current={current.key===item.key ? 'page' : undefined}
          type={current.key===item.key ? 'primary' : 'text'}
          style={{justifyContent:'flex-start',flexShrink:0}}
          disabled={busy || (s.enabled && !s.connected && item.key!=='members')}
          onClick={()=>{
            setSection(item.key);
            if (item.key==='memory') void search();
          }}>{item.label}</Button>)}
        {leave && <div style={{marginTop:'auto'}}>{leave}</div>}
      </Flex>
      <div style={{flex:1,minWidth:0,overflowY:'auto',padding:compact ? 16 : 24}}>
        <div style={{maxWidth:820}}>
          <Flex align="center" gap={12} wrap style={{marginBottom:22}}>
            <Typography.Title level={4} style={{margin:0}}>{current.label}</Typography.Title>
            {current.key==='members' && <Typography.Text type="secondary">
              {online}/{s.members.length} {tr('在线','online')} · {s.ip}
            </Typography.Text>}
          </Flex>
          {current.body}
        </div>
      </div>
    </Flex>
  </Flex>;
}
