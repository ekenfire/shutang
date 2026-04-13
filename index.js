const https = require('https');
const fs = require('fs');
const path = require('path');

// 配置 - 从环境变量读取
const CONFIG = {
  FEISHU_APP_ID: process.env.FEISHU_APP_ID,
  FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
  WIKI_URL: process.env.WIKI_URL,
  SHEET_ID: process.env.SHEET_ID, // 后备：手动配置的 sheet_id
};

// 内存缓存
let tokenCache = { value: null, expireAt: 0 };
let spreadsheetCache = { token: null, sheetId: null };

// HTML 响应
const htmlResp = (html) => ({
  statusCode: 200,
  headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  },
  body: html,
});

// JSON 响应
const jsonResp = (code, data, msg) => ({
  statusCode: code,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  },
  body: JSON.stringify(msg ? { code: code > 200 ? code : 1, msg, data: null } : { code: 0, data }),
});

// 读取 HTML 文件
function getHtml(fileName) {
  try {
    const filePath = path.join(process.cwd(), fileName);
    return fs.readFileSync(filePath, 'utf-8');
  } catch (e) {
    return null;
  }
}

// HTTP请求
const httpReq = (opts, body = null) => new Promise((resolve, reject) => {
  const req = https.request(opts, (res) => {
    let data = '';
    res.on('data', c => data += c);
    res.on('end', () => {
      try { resolve(JSON.parse(data)); } catch { resolve({ raw: data }); }
    });
  });
  req.on('error', reject);
  req.setTimeout(30000, () => reject(new Error('timeout')));
  if (body) req.write(body);
  req.end();
});

// 获取飞书token
async function getToken() {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.value && tokenCache.expireAt > now + 60) return tokenCache.value;

  const body = JSON.stringify({ app_id: CONFIG.FEISHU_APP_ID, app_secret: CONFIG.FEISHU_APP_SECRET });
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: '/open-apis/auth/v3/tenant_access_token/internal',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, body);

  if (res.code !== 0 || !res.tenant_access_token) throw new Error(`token_err: ${res.msg}`);

  tokenCache = { value: res.tenant_access_token, expireAt: now + CONFIG.TOKEN_CACHE_SECONDS };
  return tokenCache.value;
}

// 初始化 spreadsheet - 从 wiki API 获取
async function initSpreadsheet() {
  if (spreadsheetCache.token) return; // 只检查 token，sheetId 可以在读取时后备

  const token = await getToken();

  // 从 wiki URL 获取 node_token
  const match = CONFIG.WIKI_URL.match(/wiki\/([a-zA-Z0-9]+)/);
  const nodeToken = match[1];

  // 获取节点信息，得到 spreadsheet token
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/wiki/v2/spaces/get_node?token=${nodeToken}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (res.code !== 0) throw new Error(`wiki_err: ${res.msg}`);

  spreadsheetCache.token = res.data.node.obj_token;

  // 尝试用 sheets/query 获取 sheet_id（GET 方法）
  try {
    const sheetsRes = await httpReq({
      hostname: 'open.feishu.cn',
      path: `/open-apis/sheets/v3/spreadsheets/${spreadsheetCache.token}/sheets/query`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
    });

    if (sheetsRes.code === 0 && sheetsRes.data && sheetsRes.data.sheets) {
      spreadsheetCache.sheetId = sheetsRes.data.sheets[0].sheet_id;
    }
  } catch (e) {
    // sheets/query 失败，使用环境变量配置的 SHEET_ID
    if (CONFIG.SHEET_ID) {
      spreadsheetCache.sheetId = CONFIG.SHEET_ID;
    }
  }
}

// 读取表格数据
async function readSheetData(range) {
  const token = await getToken();
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/sheets/v2/spreadsheets/${spreadsheetCache.token}/values/${encodeURIComponent(range)}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (res.code !== 0) throw new Error(`sheet_data_err: ${res.msg}`);
  return res.data.valueRange.values;
}

// 解析表格数据
function parseSheetData(rows) {
  if (!rows || rows.length < 2) return [];
  const headers = rows[1];
  const data = rows.slice(2);
  return data.map(row => {
    const obj = {};
    headers.forEach((h, i) => {
      obj[h] = row[i] !== null && row[i] !== undefined ? row[i] : '';
    });
    return obj;
  });
}

// 处理列表请求
async function handleList(query) {
  await initSpreadsheet();

  const range = `${spreadsheetCache.sheetId}!A:T`;
  const rows = await readSheetData(range);
  const parsed = parseSheetData(rows);

  // 转换发布时间为日期格式
  const convertPublishTime = (val) => {
    const num = parseInt(val) || 0;
    if (num <= 0) return '';
    const timestamp = (num - 25569) * 86400 * 1000;
    return new Date(timestamp).toISOString().split('T')[0];
  };

  // 辅助函数：安全提取链接对象中的 link 字段
  const extractLink = (val) => {
    if (!val) return '';
    if (typeof val === 'string') return val;
    if (typeof val === 'object' && val.link) return val.link;
    return '';
  };

  // 辅助函数：安全转换为数字
  const toNumber = (val) => {
    if (!val && val !== 0) return 0;
    const num = parseFloat(val);
    return isNaN(num) ? 0 : num;
  };

  // 构建完整数据（不分页）
  const allDataList = parsed.map((row, index) => {
    // 处理百分比字段（带%符号）
    const parsePercent = (val) => {
      if (!val) return '';
      const str = String(val).replace('%', '');
      const num = parseFloat(str);
      if (isNaN(num)) return val;
      return (num / 100).toFixed(4); // 转为小数格式，如 0.013
    };

    return {
      id: index + 1,
      cover: extractLink(row['视频链接']),
      avatar: `https://api.dicebear.com/7.x/avataaars/svg?seed=${index + 1}`,
      name: row['达人姓名'] || '',
      douyin_id: row['抖音id'] || '',
      fans: toNumber(row['粉丝数']),
      star_cost: toNumber(row['60s星图']),
      video_duration: row['时长'] || '',
      title: row['笔记标题'] || '',
      tags: row['话题标签'] ? row['话题标签'].split(',').map(t => t.trim()) : [],
      publishTime: convertPublishTime(row['发布时间']),
      end_time: convertPublishTime(row['截止时间']),
      views: toNumber(row['播放量']),
      watchers: 0,
      likes: toNumber(row['点赞']),
      comments: row['评论数'] || '',
      favorites: toNumber(row['收藏']),
      shares: toNumber(row['转发']),
      valid_views: toNumber(row['有效播放量']),
      kol_cost: toNumber(row['KOL成本']),
      search_after_view: 0,
      search_ratio: parsePercent(row['看后搜索人群比例']),
      precise_crowd_density: toNumber(row['相关密度']),
      precise_cpm: toNumber(row['CPM']),
      valid_conversions: toNumber(row['有效转化数']),
      second_conversion_ability: toNumber(row['二传能力']),
      valid_conversion_rate: parsePercent(row['有效转化率']),
      customer_acquisition_cost: toNumber(row['获客成本'])
    };
  });

  // 分页数据（用于列表展示）
  const page = parseInt(query.page) || 1;
  const pageSize = parseInt(query.pageSize) || 12;
  const start = (page - 1) * pageSize;
  const end = start + pageSize;
  const list = allDataList.slice(start, end);

  // 返回完整数据（不分页），前端自行筛选
  return {
    list: list,
    allData: allDataList,
    total: parsed.length,
    page: page,
    pageSize: pageSize
  };
}

// 处理详情请求 - 复用handleList的数据，前端自行解析
async function handleDetail(query) {
  // 直接返回handleList的结果，前端根据id自行筛选
  return await handleList(query);
}

// 主入口
exports.handler = async (event, context) => {
  // 处理 Buffer 类型的 event
  if (Buffer.isBuffer(event)) {
    const eventStr = event.toString('utf-8');
    try {
      event = JSON.parse(eventStr);
    } catch (e) {}
  }

  let params = {};
  let path = '/';

  // 标准 HTTP event（有 httpMethod）
  if (event.httpMethod) {
    if (event.httpMethod === 'OPTIONS') return jsonResp(200, null);

    if (event.queryStringParameters) {
      Object.assign(params, event.queryStringParameters);
    }
    path = event.path || '/';
  }
  // 自定义参数格式（旧版触发器传入的参数）
  else if (event.wikiUrl || event.sheetId || event.range) {
    Object.assign(params, event);
    // 默认返回 list
    path = '/api/list';
  }

  console.log('path:', path, 'params:', JSON.stringify(params));

  try {
    // 所有请求都返回 handleList 结果，包含 list 和 detail
    const result = await handleList(params);
    return jsonResp(200, result);
  } catch (err) {
    console.error('Error:', err);
    return jsonResp(500, null, err.message);
  }
};