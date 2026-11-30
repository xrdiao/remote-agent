import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Unavailable } from '../browser.mjs';
import { attr, by } from '../context.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGN4YW5PEmIY1TCqYfhqAAC7eF4QkaqmZAAAAABJRU5ErkJggg==', 'base64');
const imagePreview = '#viewer.open .chatImagePreview img';
const stage = '#viewer.open .chatImagePreview .videoViewStage';
const scale = `(()=>{const img=document.querySelector(${attr(imagePreview)});
  return img ? new DOMMatrix(getComputedStyle(img).transform).a : null})()`;

async function pinch(b) {
  const center = await b.position(stage);
  const points = radius => [-1, 1].map((direction, id) => ({ id, x: center.x + direction * radius, y: center.y }));
  await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(24) });
  try {
    for (const radius of [36, 48, 62]) {
      await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(radius) });
    }
  } finally {
    await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  b.steps.push({ action: 'fusion-image-pinch', points: 2, initialRadius: 24, finalRadius: 62 });
}

function matchesMediaNativePrompt(actual, prompt, markdown) {
  // Codex desktop serializes the plain-text image example as escaped Markdown.
  const serialized = markdown.replace('](', ']\\(').replaceAll('_', '\\_');
  return actual === prompt || actual === prompt.replace(markdown, serialized) + '\n';
}

async function sendMediaPrompt(c, run, prompt, markdown) {
  const { b } = c;
  const sel = await b.read('viewSel');
  if (run.app !== 'codex' || sel.startsWith('codex|backend|'))
    return c.send(run, prompt, { complete: false });

  c.equal(sel.split('|').at(-1), run.thread, '发送前仍是本轮 Fusion 原生主线程');
  const before = await b.read("lastChat.items.filter(item=>item.k==='human').map(item=>item.i)");
  await c.selectSendModel(run);
  await c.draft(prompt);
  const start = b.events.length;
  const events = () => b.events.slice(start).filter(event => event.sel === sel);
  const dispatch = { events: start, selection: sel };
  c.phaseDispatches.set(run, dispatch);
  await b.click('#send');
  const sent = await b.wait(() => events().find(event => event.type === 'send'), '本轮 Fusion 主线程发送请求');
  c.check(sent.requestId && sent.operationId, '发送具有独立请求和操作 ID');
  const ack = await c.waitSendReceipt(sent, start, { expectedSelection: sel, allowLookup: true });
  dispatch.confirmed = true;
  const rows = await b.wait(`(()=>{
    if(viewSel!==${attr(sel)}||lastChat?.thread!==${attr(run.thread)}||pendingSends.has(${attr(sent.requestId)}))return null;
    const rows=lastChat.items.filter(item=>item.k==='human'&&!${JSON.stringify(before)}.includes(item.i));
    return rows.some(item=>item.i===${attr(ack.messageId)}||item.nativeIds?.includes(${attr(ack.messageId)}))
      ? rows.map(({i,t})=>({i,t})) : null;
  })()`, '同一原生回执的 Fusion 用户消息');
  c.equal(rows.length, 1, '同一次发送只新增一条原生用户消息');
  c.check(matchesMediaNativePrompt(rows[0].t, prompt, markdown), '原生完整正文与本轮输入或已核对的桌面序列化一致');
  const receipt = { native: { requestId: ack.requestId, operationId: ack.operationId, messageId: ack.messageId, selection: ack.sel } };
  c.assertSingleDispatch(receipt);
  const turn = ack.turnId || await b.wait(`viewSel===${attr(sel)}&&lastChat?.thread===${attr(run.thread)}&&lastChat.run?.id`, '媒体发送的原生 Codex 轮次');
  receipt.nativeStandard = await c.verifyCodexTurnTier(run, turn);
  return receipt;
}

async function openTaskDialogue(c, run, taskId) {
  const { b } = c;
  await b.home();
  await b.click('#ovTabs [data-v="fusion"]');
  await b.click(by('data-fusion-board-tasks', run.id) + by('data-computer', c.computer));
  await b.wait(`fusionViewOwner?.runId===${attr(run.id)}&&fusionViewOwner?.kind==='tasks'`, '本轮工作台任务列表');
  await b.click('button.fusion-tree-task' + by('data-fusion-task', taskId));
  const owner = `fusionViewOwner?.computer===${attr(c.computer)}&&fusionViewOwner.runId===${attr(run.id)}
    &&fusionViewOwner.kind==='task'&&fusionViewOwner.taskId===${attr(taskId)}`;
  const binding = await b.wait(`(()=>{if (!(${owner})) return null;
    const view=fusionRunFor(${attr(c.computer)},${attr(run.id)}), attempt=view?.attempts.at(-1);
    const detail=fusionSurface().querySelector('[data-fusion-dialogue]');
    const binding=view?.bindings.find(row=>row.id===attempt?.bindingId);
    return binding?.threadId&&detail?.dataset.binding===binding.id&&detail.dataset.attempt===attempt.id
      ? {id:binding.id,thread:binding.threadId,attempt:attempt.id,surface:fusionSurface().id} : null;})()`, '任务详情与原生执行绑定');
  const detail = '#' + binding.surface + ' ' + by('data-binding', binding.id) + by('data-attempt', binding.attempt);
  await b.click(detail + '>summary');
  const content = `fusionContents.get(${attr([c.computer, run.id, binding.id].join('|'))})`;
  await b.wait(`(${owner})&&${content}?.thread===${attr(binding.thread)}`, '同一原生线程的任务对话');
  return { binding, detail, content };
}

export async function ensureMediaPermission(c, run) {
  const { b } = c, selection = 'codex|backend|' + run.thread;
  c.equal(await b.read('viewSel'), selection, '媒体验收权限限定于本轮后台主线程');
  c.equal(await b.read('currentFusionRun()?.id'), run.id, '媒体验收权限限定于本轮工作台');
  const before = await c.menu('permission');
  const choice = before.find(row => row.label === 'Approve for me');
  c.check(choice && !choice.disabled, '原生菜单提供 Approve for me');
  if (!choice.checked) {
    await b.click('#sheet [data-kind="permission"][data-label="Approve for me"]');
    await b.wait('!modelSwitchRequest', '本轮主线程权限设置回执');
  }
  const after = await c.menu('permission');
  c.check(after.some(row => row.label === 'Approve for me' && row.checked),
    '本轮主线程原生权限回读为 Approve for me');
  c.equal(await b.read('viewSel'), selection, '权限设置后仍为本轮主线程');
  await b.dismiss();
  const evidence = { run: run.id, thread: run.thread, selection, before, after };
  b.steps.push({ action: 'fusion-media-permission', ...evidence });
  return evidence;
}

export default [
  { id: 'fusion.resume', title: '已停止工作台核对继续并恢复原生主会话', refs: ['F19', 'X10', 'X11'], mode: 'write', async run(c) {
    const { b } = c, run = c.fusion.find(row => row.thread);
    const state = run && `fusionWorkspaces.get(${attr(c.computer)})?.runs.find(row=>row.id===${attr(run.id)})`;
    if (!state || await b.read(`(${state})?.status`) !== 'stopped')
      throw new Unavailable('请在同次运行先通过 fusion.create 和 fusion.stop');
    const before = await b.read(state);
    const surface = await b.read('fusionSurface().id');
    await b.click('#' + surface + ' [data-fusion-resume]');
    const after = await b.wait(`(()=>{const row=${state};
      return row?.status==='waiting'&&row?.main?.target?.threadId===${attr(run.thread)}?row:null;})()`, '原工作台恢复等待状态和同一原生绑定');
    c.equal(after.main.bindingId, before.main.bindingId, '恢复沿用同一主 Agent 原生绑定');
    c.equal(after.main.target.windowId, before.main.target.windowId, '恢复沿用同一个原生窗口');
    c.equal(after.tasks.total, before.tasks.total, '恢复没有新增、丢失或重复派发任务');
    await b.dismiss();
    return { run: run.id, bindingId: after.main.bindingId, thread: run.thread, status: after.status, tasks: after.tasks.total };
  } },
  { id: 'fusion.details-media', title: 'Fusion 子任务原生图片触控放大与项目路径预览', refs: ['F10', 'F11', 'F19', 'R10', 'X08'],
    mode: 'generate', async run(c) {
      if (!c.options.mobile) throw new Unavailable('需要手机视口的双指触控');
      const { b } = c, run = c.fusion.find(row => row.thread);
      if (!run) throw new Unavailable('请在同次运行选中 fusion.create，使用本轮专用工作台');
      const marker = c.marker + '-FUSION-IMAGE', name = marker + '.png';
      const file = path.join(run.root, name);
      const sha256 = createHash('sha256').update(png).digest('hex');
      await fs.writeFile(file, png, { flag: 'wx' });
      await b.home();
      await b.click('#ovTabs [data-v="fusion"]');
      await b.click(by('data-fusion-open', run.id) + by('data-computer', c.computer));
      await b.wait(`windowReady&&currentFusionRun()?.id===${attr(run.id)}&&lastChat?.thread===${attr(run.thread)}`, '本轮专用主会话');
      const model = c.options.targets?.fusion?.workerModel;
      const backendQa = run.app === 'codex' && c.options.targets.fusion?.backendOnly === true;
      const worker = backendQa ? '用 Codex 后台子 Agent。先核对原生候选，只用 gpt-6.2-sol / high / Standard。'
        : model ? `用 OpenCode 子 Agent，先核对原生模型 ${model}。` : '用 Codex 子 Agent。';
      const displayPath = file.split(path.sep).join('/');
      const markdown = `![${marker}](${displayPath})`;
      const prompt = `这是本轮独立测试工作台。用 ra_fusion 建立一项工作，${worker}
派单一个只读子任务，任务 ID 设为 media。让子 Agent 原样回复一行 Markdown ${markdown}，不要打开、修改文件或运行其他命令。
按回读的真实结果审阅、finish 交付，最后单独回复 ${marker}-DONE。`;
      if (backendQa) await ensureMediaPermission(c, run);
      const sent = await sendMediaPrompt(c, run, prompt, markdown);
      const runState = `fusionWorkspaces.get(${attr(c.computer)})?.runs.find(row=>row.id===${attr(run.id)})`;
      await b.wait(`(${runState})?.works?.done>0&&lastChat?.thread===${attr(run.thread)}&&!lastChat.busy
        &&lastChat.items.some(item=>item.k==='assistant'&&item.t?.includes(${attr(marker + '-DONE')}))`,
      '本轮任务交付和主控原生终态', c.options.generationTimeout);
      const { detail, binding, content } = await openTaskDialogue(c, run, 'media');
      const nativeImage = await b.read(`(()=>{const item=${content}.items.find(row=>row.k==='assistant'&&row.t?.includes(${attr(marker)}));
        const source=item?.imageRefs?.[${attr(displayPath)}];
        return source?.startsWith('chat-image:') ? {message:item.i,id:source.slice(11)} : null;})()`);
      if (!nativeImage) throw new Unavailable('实际任务已交付，原生回复没有提交可签名的项目图片引用');
      const image = detail + ' img[data-chat-image-preview]' + by('data-chat-image', nativeImage.id);
      const info = await b.wait(`(async()=>{const img=document.querySelector(${attr(image)});
        if (!img?.complete||!img.naturalWidth) return null;
        const response=await fetch(img.currentSrc);const bytes=await response.arrayBuffer();
        const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))]
          .map(x=>x.toString(16).padStart(2,'0')).join('');
        return {width:img.naturalWidth,height:img.naturalHeight,sha256:hash};})()`, '实际签名图片加载并可解码');
      c.equal(info.sha256, sha256, 'Fusion 详情的图片字节与本次项目文件一致');
      c.equal(info.width * info.height, 256, '真实项目图片完整解码');
      let zoom, screenshot;
      try {
        await b.click(image);
        await b.wait(`document.querySelector(${attr(imagePreview)})?.naturalWidth===${info.width}`, '真实图片灯箱打开');
        c.equal(await b.read(scale), 1, '初始灯箱缩放为原始比例');
        await pinch(b);
        zoom = await b.wait(`(${scale})>=2&&(${scale})`, '真实双指放大至少两倍');
        await b.click('#viewer.open .chatImagePreview .videoViewTools button');
        await b.wait(`(${scale})===1`, '点击适应后还原缩放');
        screenshot = await b.screenshot('fusion-detail-media');
      } finally {
        if (await b.has('#viewer.open #vClose')) {
          await b.click('#viewer.open #vClose');
          await b.wait("!document.getElementById('viewer').classList.contains('open')", '关闭图片灯箱并返回原详情');
        }
      }
      b.steps.push({ action: 'fusion-detail-image-verified', run: run.id, binding, nativeImage, info, zoom, screenshot });
      try {
        await b.click(detail + ' ' + by('data-file', displayPath));
        await b.wait(`document.getElementById('viewer').classList.contains('open')
          &&document.getElementById('vPath').textContent.includes(${attr(displayPath)})
          &&document.querySelector('#vBody img')?.naturalWidth===${info.width}`, '路径芯片打开同一项目的真实文件');
      } finally {
        if (await b.has('#viewer.open #vClose')) await b.click('#viewer.open #vClose');
        await b.dismiss();
      }
      return { run: run.id, native: sent.native, binding, nativeImage, info, zoom, file: displayPath, screenshot };
    } },
];
