'use strict';

// 局域网 Web 版能调哪些后台通道。
// 原则：默认拒绝。手机端够不着的（弹 Windows 原生框、要桌面硬件、写密钥）
// 一律不放行，免得手机点一下、电脑上卡着等一个永远不会有人点的对话框。
//
// 判定方式不是拍脑袋：tests/web-policy.test.cjs 会把这里的每个通道追到
// main.cjs 的处理函数里，只要函数体（含它调用的本地函数）碰了
// dialog / desktopCapturer / safeStorage 写入 / shell.openExternal，
// 就直接判红——加通道时忘了这茬会当场被测试抓住。

// 只看不写：列表、状态、纯计算。
const READ = [
  'list',              // 项目 + 合集 + 模型状态，手机首屏全靠它
  'modelStatus',       // 已配置哪个模型（不含密钥）
  'jobList',           // 生成作业进度，遥控器的眼睛
  'searchLibrary',     // 全库检索
  'tagList',
  'exportList',
  'promptRules',
  'speakerGroups',
  'promptPresets',
  'subtitleCoverage',
  'watchList',
  'workspaceSettings',
  'feedList',
  'searchStatus',
  'deliveryStatus',    // 第三方投递配置状态（不含密钥）
  'pptxStatus',
  'envStatus',
  'onboardingStatus',
  'vaultStatus',
  'imageStatus',
  'exportOpen',
  'studioCompute',     // 字幕分段的纯计算，不落盘
  'visualPreview',     // 导图/图表的预览数据
  'composeProject',    // 拼装导出预览（纯计算，不落盘）
  'lanStatus',         // 手机访问自己的状态
  'demo',
  'baiduStatus',       // 网盘有没有授权（只回布尔和到期时间，不含令牌）
  'baiduList',         // 列网盘目录：手机上挑课程挺顺手的
  'baiduShareOpen',    // 解析百度分享链接并列根目录
  'baiduShareList',    // 列百度分享子目录
  'quarkStatus',       // 夸克登录状态（不含 Cookie）
  'quarkShareOpen',    // 解析夸克分享链接并列根目录
  'quarkShareList',    // 列夸克分享子目录
  'probeOnline',       // 探测 B 站分P/合集选集，只读无弹窗
  'usageSummary',      // 用量：手机上也想知道花了多少
  'dagStatus',         // 增量计算依赖图脏节点状态（只读）
  'listVersions',      // 笔记/学习卡版本历史列表（只读）
  'diffVersion'        // 历史版本与当前内容差异对比（只读）
];

// 遥控器：手机上按下按钮，让电脑去干活。都是不弹框的写操作。
const REMOTE = [
  'importOnline',      // 链接导入（B 站等），这是手机最想干的事
  'importOnlineBatch', // 批量在线导入（B 站多 P / 合集勾选导入）
  'downloadProjectMedia', // 按需下载原视频（补齐仅字幕导入项目的视频）
  'importPodcast',     // 播客单集导入（小宇宙等提取直链音频）
  'importTextProject', // 推送已登录网页正文直接入库
  'cancelOnline',
  'generate',          // 生成笔记
  'batchGenerate',     // 批量总结
  'generateLearning',  // 学习卡 / 导图 / 章节
  'incrementalRecompute', // 增量局部重算受影响产物
  'translate',         // 翻译字幕
  'setTranslationTrack',    // 切换当前字幕语言轨
  'removeTranslationTrack', // 删除字幕语言轨
  'deleteCustomSummary',    // 删除指定自定义总结版本
  'restoreVersion',         // 恢复历史版本（自动备份当前）
  'deleteVersion',          // 删除单条历史版本
  'translateVision',   // 画面翻译：纯模型调用，不弹框，手机上也该能用
  'proofread',         // AI 校对
  'jobRetry',
  'askProjects',       // 跨项目问答
  'agent',             // Agent 模式：多步查证后回答
  'webSearch',         // 联网搜索

  'summarizeWeb',      // 网页正文抓取与总结
  'polishText',        // 文字润色
  'askFrame',
  'deliverNote',       // 投递组合后的笔记到 Notion / Obsidian / Webhook
  'summarizeFrames',
  'createPodcast',
  'savePodcast',
  'cancelPodcast',
  'update',            // 改标题 / 标签 / 笔记 / 字幕文本，纯数据写
  'annotation',        // 时间笔记
  'updateFlashcard',
  'setActiveProject',
  'savePromptRules',
  'savePromptPreset',
  'deletePromptPreset',
  'tagRename',
  'tagDelete',
  'feedAdd',
  'feedRemove',
  'feedCheck',
  'baiduImport',       // 让电脑去下载网盘里的课程，手机上等着收项目
  'baiduCancel',
  'baiduShareImport',  // 让电脑下载百度分享链接里的课程
  'baiduShareCancel',
  'panCaptchaSubmit',  // 提交网盘验证码
  'quarkShareImport',  // 让电脑下载夸克分享链接里的课程
  'quarkShareCancel',
  'quarkCleanupTemp'   // 清理夸克临时转存目录
];

const ALLOWED = new Set([...READ, ...REMOTE]);

// 明确写清楚为什么不给，手机端弹的提示直接用这句。
const DENIED = {
  importFiles: '从手机选不到电脑上的文件，请在电脑上导入。',
  importBatch: '批量导入要在电脑上选文件。',
  importPdf: '从手机选不到电脑上的 PDF 文件，请在电脑上导入。',
  removeProject: '删除项目要在电脑上确认。',
  burnSubtitles: '烧录字幕要在电脑上选保存位置。',
  transcribe: '语音转字幕要在电脑上跑，而且可能弹确认框。',
  ocrSubtitles: '识别硬字幕要在电脑上跑。',
  courseware: '导出课件要在电脑上选保存位置。',
  exportPptx: '导出 PPT 要在电脑上选保存位置。',
  exportInfographic: '导出图片要在电脑上选保存位置。',
  exportChart: '导出图表要在电脑上选保存位置。',
  exportAnim: '导出动画要在电脑上选保存位置。',
  exportAudio: '导出音频要在电脑上选保存位置。',
  exportFile: '导出文件要在电脑上选保存位置。',
  exportPodcast: '导出播客要在电脑上选保存位置。',
  exportSubtitlesBatch: '批量导出字幕要在电脑上选目录。',
  exportAllSubtitles: '导出字幕要在电脑上选目录。',
  saveFrame: '截图保存在电脑上，手机上看不到。',
  saveClip: '剪片段要在电脑上选保存位置。',
  saveComposed: '导出内容要在电脑上选保存位置。',
  saveText: '保存文本要在电脑上选位置。',
  createPhotoStory: '照片故事要在电脑上选照片。',
  pickImages: '选照片要在电脑上选。',
  generateImages: '生成配图要在电脑上选保存位置。',
  exportXhsCards: '导出小红书图文卡片要在电脑上选保存位置。',
  mergeProjects: '合并视频要在电脑上选文件。',
  vaultChoose: '笔记库目录只能在电脑上选。',
  vaultClear: '清空笔记库目录只能在电脑上改。',
  exportVault: '写入笔记库是电脑上的目录操作。',
  chooseDownloadDir: '下载目录只能在电脑上改。',
  chooseCookiesFile: 'cookies 文件只能在电脑上选。',
  clearCookiesFile: 'cookies 设置只能在电脑上改。',
  loginSiteCookies: '网页登录获取凭证只能在电脑端窗口里操作。',
  resetDownloadDir: '下载目录只能在电脑上改。',
  watchAdd: '监控目录只能在电脑上选。',
  watchRemove: '文件夹监控在电脑上管。',
  pickWhisperDir: '语音模型目录只能在电脑上改。',
  subtitleFile: '导入字幕文件要在电脑上选。',
  importSubtitleTrack: '导入字幕轨要在电脑上选文件。',
  beginRecording: '录音录屏用的是电脑的麦克风和屏幕。',
  appendRecording: '录音录屏用的是电脑的麦克风和屏幕。',
  finishRecording: '录音录屏用的是电脑的麦克风和屏幕。',
  displaySources: '录屏源只有电脑上有。',
  selectDisplaySource: '录屏源只有电脑上有。',
  openCapture: '闪念录音要在电脑上录。',
  openExternal: '在手机上下载/打开链接请直接点界面里的链接。',
  saveModelSettings: '模型密钥只能在电脑上填。',
  saveSearchSettings: '检索密钥只能在电脑上填。',
  saveDeliverySettings: '第三方投递密钥与地址只能在电脑上配置。',
  saveImageSettings: '配图密钥只能在电脑上填。',
  collections: '合集的增删改在电脑上做。',
  setTranscribeOptions: '语音转写设置只能在电脑上改。',
  productionOpen: '视频制作环境在电脑上。',
  productionCreate: '视频制作环境在电脑上。',
  productionSave: '视频制作环境在电脑上。',
  productionClone: '视频制作环境在电脑上。',
  productionSelect: '视频制作环境在电脑上。',
  productionStart: '渲染在电脑上跑。',
  productionJob: '渲染进度只在电脑上看。',
  productionExport: '导出成片要在电脑上选位置。',
  baiduSaveApp: '百度网盘的应用密钥只能在电脑上填。',
  baiduAuthUrl: '百度网盘授权要在电脑上完成。',
  baiduAuthorize: '百度网盘授权要在电脑上完成。',
  baiduQrStart: '百度网盘扫码登录要在电脑上操作。',
  baiduQrPoll: '百度网盘扫码登录要在电脑上操作。',
  baiduCookieLogin: '百度网盘 Cookie 凭证只能在电脑上保存。',
  baiduCookieLogout: '百度网盘账号退出只能在电脑上操作。',
  quarkQrStart: '夸克网盘扫码登录要在电脑上操作。',
  quarkQrPoll: '夸克网盘扫码登录要在电脑上操作。',
  quarkCookieLogin: '夸克网盘 Cookie 凭证只能在电脑上保存。',
  quarkCookieLogout: '夸克网盘账号退出只能在电脑上操作。',
  saveUsagePrices: '用量单价是设置项，在电脑上改。',
  // 它接受任意地址让主进程代发请求，对局域网客户端等于一个内网探测原语。
  probeModels: '探测模型服务只在电脑上做。',
  testModelConnection: '测试模型连接涉及本机密钥与外部接口，只在电脑上做。',
  saveOnboardingState: '首次引导配置请在电脑端完成。'
};

const CONDITIONAL = new Set(['exportPptx', 'exportInfographic', 'exportChart', 'exportAnim', 'exportFile']);

function isAllowed(channel, args = []) {
  if (CONDITIONAL.has(channel)) {
    const options = Array.isArray(args) ? args[args.length - 1] : null;
    return Boolean(options && typeof options === 'object' && !Array.isArray(options) && typeof options.savePath === 'string' && options.savePath.trim());
  }
  return ALLOWED.has(channel);
}

function denyReason(channel) {
  if (typeof channel !== 'string' || !channel) return '通道名无效。';
  const known = DENIED[channel];
  if (known) return known;
  // 没登记过的通道：宁可不给，也不要猜。
  return '「' + channel + '」在手机端没有开放，请在电脑上操作。';
}

module.exports = { READ, REMOTE, ALLOWED, DENIED, isAllowed, denyReason };
