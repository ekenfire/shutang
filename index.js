import https from 'https';

// 配置
const CONFIG = {
  FEISHU_APP_ID: process.env.FEISHU_APP_ID || '',
  FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET || '',
  TOKEN_CACHE_SECONDS: 6600, // 缓存1小时50分钟
};

// 内存缓存
let tokenCache = { value: null, expireAt: 0 };

// 标准响应
const resp = (code, data, msg) => ({
  statusCode: code,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  },
  body: JSON.stringify(msg ? { success: false, error: msg } : { success: true, data }),
});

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

// 解析Wiki URL获取spaceId和nodeToken
function parseWikiUrl(url) {
  if (!url || typeof url !== 'string') return null;

  // 匹配 https://{spaceId}.feishu.cn/wiki/{nodeToken}
  const match = url.match(/https:\/\/([^\.]+)\.feishu\.cn\/wiki\/([^\/\?\s]+)/);
  if (match) {
    return { spaceId: match[1], nodeToken: match[2] };
  }
  return null;
}

// 获取Wiki节点信息 - 使用 node_token 直接查询
async function fetchWikiNodeByToken(nodeToken) {
  const token = await getToken();

  // 先尝试使用 Wiki API 直接通过 node_token 获取节点信息
  // GET /open-apis/wiki/v2/nodes/{node_token}
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/wiki/v2/nodes/${nodeToken}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (res.code !== 0) {
    // 如果失败，尝试知识库 API
    // GET /open-apis/wiki/v2/knowledgebases/{knowledge_id}/nodes/{node_token}
    // 这里尝试从 node_token 解析知识库信息
    console.log('Wiki nodes API failed, trying knowledge base API:', res.msg);
    throw new Error(`wiki_api_err: ${res.msg}`);
  }

  return res.data?.node;
}

// 通过 space_token 获取 space_id (兼容旧方式)
async function fetchSpaceIdByToken(spaceToken) {
  const token = await getToken();
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/wiki/v2/spaces?space_token=${encodeURIComponent(spaceToken)}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (res.code !== 0) throw new Error(`space_token_err: ${res.msg}`);

  // 从返回的空间列表中找到匹配的 space_token 对应的空间
  const spaces = res.data?.items || [];
  const space = spaces.find(s => s.space_token === spaceToken);
  if (!space) {
    // 如果找不到，尝试直接使用 spaceToken 作为 space_id（可能是数字字符串）
    if (!isNaN(Number(spaceToken))) {
      return Number(spaceToken);
    }
    throw new Error(`space_not_found: cannot find space with token ${spaceToken}`);
  }

  return space.space_id;
}

// 获取Wiki节点信息 (使用 space_id 的旧方式)
async function fetchWikiNode(spaceId, nodeToken) {
  const token = await getToken();
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/wiki/v2/spaces/${spaceId}/nodes/${nodeToken}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (res.code !== 0) throw new Error(`wiki_api_err: ${res.msg}`);
  return res.data?.node;
}

// 获取电子表格工作表列表
async function fetchSheetList(spreadsheetToken) {
  const token = await getToken();
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/sheets/v3/spreadsheets/${spreadsheetToken}/sheets/query`,
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
  }, JSON.stringify({}));

  if (res.code !== 0) throw new Error(`sheet_list_err: ${res.msg}`);
  return res.data?.sheets || [];
}

// 获取电子表格数据
async function fetchSheetData(spreadsheetToken, sheetId, range = '') {
  const token = await getToken();
  const rangePath = range ? `!${range}` : '';
  const res = await httpReq({
    hostname: 'open.feishu.cn',
    path: `/open-apis/sheets/v3/spreadsheets/${spreadsheetToken}/sheets/${sheetId}${rangePath}/values?valueRenderOption=FORMATTED_VALUE`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (res.code !== 0) throw new Error(`sheet_data_err: ${res.msg}`);
  return res.data;
}

// 将Sheets数据转换为记录格式
function sheetDataToRecords(values, fieldMap = {}) {
  if (!values || values.length === 0) return [];

  // 第一行作为表头
  const headers = values[0];
  const dataRows = values.slice(1);

  return dataRows.map((row, index) => {
    const record = {
      id: `row_${index + 2}`,
      rowNum: index + 2,
    };

    const raw = {};
    const errors = [];

    headers.forEach((header, colIndex) => {
      const cellValue = row[colIndex] !== undefined ? row[colIndex] : '';
      raw[header] = cellValue;

      // 应用字段映射
      const mappedKey = fieldMap[header] || header;

      // 检测 #N/A 并转为 null
      if (cellValue === '#N/A' || (typeof cellValue === 'string' && cellValue.trim() === '#N/A')) {
        record[mappedKey] = null;
        errors.push(mappedKey);
      } else {
        record[mappedKey] = cellValue;
      }
    });

    record._raw = raw;
    if (errors.length > 0) {
      record._errors = errors;
    }

    return record;
  });
}

// 检测是否为 #N/A 错误值
function isNA(value) {
  if (value === '#N/A') return true;
  if (typeof value === 'string' && value.trim() === '#N/A') return true;
  return false;
}

// 抖音链接识别
function parseDouyinLinks(text) {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/https?:\/\/(?:v\.douyin\.com|www\.iesdouyin\.com|webcast\.amemv\.com)[^\s"]+/g);
  return matches ? [...new Set(matches)] : [];
}

// 抓取抖音封面
async function fetchDouyinInfo(url) {
  try {
    // 解析短链接获取真实URL
    const res = await httpReq({
      hostname: 'v.douyin.com',
      path: url.replace('https://v.douyin.com', ''),
      method: 'HEAD',
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15',
        'Accept': '*/*',
      },
    });

    // 从返回数据中提取视频ID或封面
    let videoId = null, coverUrl = null;

    // 尝试从URL解析
    const urlMatch = url.match(/video\/(\d+)/) || url.match(/(\d{19})/);
    if (urlMatch) videoId = urlMatch[1];

    // 返回标准化数据
    return {
      url,
      videoId,
      cover: coverUrl,
      fetchedAt: new Date().toISOString(),
      note: '抖音API限制，需接入官方SDK获取完整数据',
    };
  } catch (e) {
    return { url, error: e.message, fetchedAt: new Date().toISOString() };
  }
}

// 处理链接字段的抖音信息
async function processLinkFields(records, linkFields) {
  if (!linkFields || linkFields.length === 0) return records;

  const linkPromises = [];

  records.forEach(record => {
    linkFields.forEach(field => {
      const value = record[field];
      if (!value || typeof value !== 'string') return;

      const links = parseDouyinLinks(value);
      links.forEach(url => {
        linkPromises.push(
          fetchDouyinInfo(url).then(info => ({ recordId: record.id, field, info }))
        );
      });
    });
  });

  if (linkPromises.length === 0) return records;

  const linkResults = await Promise.all(linkPromises);

  // 合并结果
  const linkData = {};
  linkResults.forEach(({ recordId, field, info }) => {
    if (!linkData[recordId]) linkData[recordId] = {};
    if (!linkData[recordId][field]) linkData[recordId][field] = [];
    linkData[recordId][field].push(info);
  });

  return records.map(r => {
    const extra = linkData[r.id] || {};
    return { ...r, _linkMeta: extra };
  });
}

// 主入口
export const handler = async (event, context) => {
  // 处理CORS预检
  if (event.httpMethod === 'OPTIONS') return resp(200, null);

  try {
    // 调试：先打印原始 event 类型和内容
    console.log('=== Raw Event Debug ===');
    console.log('event type:', typeof event);
    console.log('event isArray:', Array.isArray(event));
    console.log('event string:', JSON.stringify(event).substring(0, 2000));
    console.log('=======================');

    // 解析参数 - 兼容阿里云函数计算的多种触发方式
    let params = {};

    // 如果 event 是 Buffer（阿里云 FC 某些情况会这样传递），转换为字符串
    if (Buffer.isBuffer(event)) {
      console.log('Event is Buffer, converting to string');
      event = event.toString('utf-8');
      console.log('Buffer converted to string:', event.substring(0, 200));
    }

    // 如果 event 是字符串，先尝试解析为对象（阿里云某些触发器会这样传递）
    if (typeof event === 'string') {
      console.log('Event is string, trying to parse as JSON');
      try {
        const parsed = JSON.parse(event);
        if (typeof parsed === 'object' && parsed !== null) {
          event = parsed;
          console.log('Parsed event from string to object');
        }
      } catch (e) {
        console.log('Failed to parse event string as JSON:', e.message);
      }
    }

    // 如果 event 是数组（阿里云某些测试情况），尝试从第一个元素获取参数
    if (Array.isArray(event) && event.length > 0) {
      console.log('Event is array, trying to extract from first element');
      const firstItem = event[0];
      if (firstItem && typeof firstItem === 'object') {
        Object.assign(params, firstItem);
      } else if (typeof firstItem === 'string') {
        // 数组第一个元素是字符串，尝试解析为 JSON
        try {
          const parsed = JSON.parse(firstItem);
          if (typeof parsed === 'object' && parsed !== null) {
            Object.assign(params, parsed);
          }
        } catch (e) {
          console.log('Failed to parse array[0] as JSON:', e.message);
        }
      }
    }

    // 1. 尝试从 body 解析 (HTTP POST)
    if (event.body) {
      try {
        const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        Object.assign(params, body);
      } catch (e) {
        console.log('Failed to parse body:', e.message);
      }
    }

    // 2. 尝试从 queryParameters 获取 (HTTP GET)
    if (event.queryParameters) {
      Object.assign(params, event.queryParameters);
    }

    // 3. 尝试从 pathParameters 获取
    if (event.pathParameters) {
      Object.assign(params, event.pathParameters);
    }

    // 4. 直接检查 event 的顶层属性 (某些触发器可能直接传递参数)
    const directParams = ['wikiUrl', 'spaceId', 'nodeToken', 'sheetId', 'range', 'fieldMap', 'linkFields'];
    directParams.forEach(key => {
      if (event[key] !== undefined && params[key] === undefined) {
        params[key] = event[key];
      }
    });

    // 调试日志 - 输出收到的参数
    console.log('=== Debug Info ===');
    console.log('event keys:', Object.keys(event));
    console.log('params:', JSON.stringify(params));
    console.log('==================');

    const {
      wikiUrl,       // Wiki 完整 URL
      spaceId,       // 知识库空间ID（也可手动指定）
      nodeToken,     // 节点Token（也可手动指定）
      sheetId,       // 指定工作表ID（可选）
      range,         // 指定数据范围（可选）
      fieldMap = {}, // 字段映射
      linkFields = [] // 需要解析抖音链接的字段
    } = params;

    // 验证配置
    if (!CONFIG.FEISHU_APP_ID || !CONFIG.FEISHU_APP_SECRET) {
      return resp(500, null, 'Server config error: Missing FEISHU_APP_ID or FEISHU_APP_SECRET');
    }

    // 解析Wiki URL或验证参数
    let wikiParams = null;
    if (wikiUrl) {
      wikiParams = parseWikiUrl(wikiUrl);
    }
    if (!wikiParams && spaceId && nodeToken) {
      wikiParams = { spaceId, nodeToken };
    }
    if (!wikiParams) {
      return resp(400, null, 'Missing wikiUrl or (spaceId + nodeToken). wikiUrl format: https://{spaceId}.feishu.cn/wiki/{nodeToken}');
    }

    // 1. 获取Wiki节点信息
    // 先尝试直接通过 node_token 获取（适用于 space_token 场景）
    let node = null;
    try {
      node = await fetchWikiNodeByToken(wikiParams.nodeToken);
    } catch (e) {
      console.log('fetchWikiNodeByToken failed, trying with space_id:', e.message);
      // 回退：尝试 space_token -> space_id -> API
      let numericSpaceId = wikiParams.spaceId;
      if (typeof wikiParams.spaceId === 'string' && isNaN(Number(wikiParams.spaceId))) {
        // 是字符串token，不是整数，需要转换
        try {
          numericSpaceId = await fetchSpaceIdByToken(wikiParams.spaceId);
        } catch (e2) {
          console.log('fetchSpaceIdByToken failed:', e2.message);
          // 如果转换失败，尝试直接用 spaceId 作为数值
          numericSpaceId = Number(wikiParams.spaceId);
          if (isNaN(numericSpaceId)) {
            return resp(500, null, `Cannot resolve space_id: ${e2.message}`);
          }
        }
      }
      node = await fetchWikiNode(numericSpaceId, wikiParams.nodeToken);
    }

    if (!node) {
      return resp(500, null, 'Wiki node not found');
    }

    const objType = node.obj_type; // 'sheet' 或其他
    const spreadsheetToken = node.obj_token;

    if (!spreadsheetToken) {
      return resp(500, null, 'Wiki node has no spreadsheet token');
    }

    // 2. 获取工作表ID
    let targetSheetId = sheetId;
    if (!targetSheetId) {
      const sheets = await fetchSheetList(spreadsheetToken);
      if (sheets.length === 0) {
        return resp(500, null, 'No sheets found in spreadsheet');
      }
      targetSheetId = sheets[0].sheet_id; // 默认取第一个工作表
    }

    // 3. 获取电子表格数据
    const sheetData = await fetchSheetData(spreadsheetToken, targetSheetId, range);
    const values = sheetData?.values || [];

    if (values.length === 0) {
      return resp(200, { total: 0, records: [], _meta: { node, sheetId: targetSheetId } });
    }

    // 4. 转换为记录格式
    let records = sheetDataToRecords(values, fieldMap);

    // 5. 处理链接字段（抖音封面）
    if (linkFields.length > 0) {
      records = await processLinkFields(records, linkFields);
    }

    return resp(200, {
      total: records.length,
      records: records,
      _meta: {
        node,
        sheetId: targetSheetId,
        range: sheetData?.range,
        spreadsheetToken: spreadsheetToken.substring(0, 8) + '...',
      }
    });

  } catch (err) {
    console.error('Error:', err);
    return resp(500, null, err.message);
  }
};
