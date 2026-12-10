const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { once } = require('events');
const { createReadStream, createWriteStream } = fs;

/**
 * 获取几何类型的权重：面=0，线=1，点=2，其他=-1
 */
function getGeometryWeight(feature) {
    if (!feature.geometry || !feature.geometry.type) return -1;
    const type = feature.geometry.type;
    if (type === 'Polygon' || type === 'MultiPolygon') return 0;
    if (type === 'LineString' || type === 'MultiLineString') return 1;
    if (type === 'Point' || type === 'MultiPoint') return 2;
    return -1; // 其他类型（如GeometryCollection）放在最后
}

/**
 * 排序 FeatureCollection 中的 features：面 → 线 → 点
 */
function sortFeaturesByGeometry(features) {
    return features.slice().sort((a, b) => {
        return getGeometryWeight(a) - getGeometryWeight(b);
    });
}

/**
 * 格式化 JSON（2 空格缩进），冒号后不加空格：输出 "key":"value" 而非 "key": value
 * 等价于 JSON.stringify(value, null, 2) 去掉冒号后的空格，但不会误改字符串内容
 * @param {*} value   任意可序列化值
 * @param {number} indent 当前缩进空格数
 * @returns {string}
 */
function stringifyPretty(value, indent = 0) {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (typeof value.toJSON === 'function') return stringifyPretty(value.toJSON(), indent);

    const pad = ' '.repeat(indent);
    const innerPad = ' '.repeat(indent + 2);

    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        const items = value.map((item) => innerPad + stringifyPretty(item, indent + 2));
        return '[\n' + items.join(',\n') + '\n' + pad + ']';
    }

    const keys = Object.keys(value).filter(
        (key) => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol'
    );
    if (keys.length === 0) return '{}';
    const items = keys.map(
        (key) => innerPad + JSON.stringify(key) + ':' + stringifyPretty(value[key], indent + 2)
    );
    return '{\n' + items.join(',\n') + '\n' + pad + '}';
}

// ==================== bbox 计算 ====================

/** 创建一个空的范围对象 */
function createExtent() {
    return {
        minLng: Infinity, minLat: Infinity,
        maxLng: -Infinity, maxLat: -Infinity,
        minZ: Infinity, maxZ: -Infinity,
    };
}

/**
 * 递归遍历坐标数组，更新范围
 * @param {object} extent createExtent() 返回的对象
 * @param {Array}  coords 坐标数组（位置数组或嵌套数组）
 */
function extendExtentByCoords(extent, coords) {
    if (!Array.isArray(coords) || coords.length === 0) return;
    if (typeof coords[0] === 'number') {
        const [lng, lat, z] = coords;
        if (lng < extent.minLng) extent.minLng = lng;
        if (lng > extent.maxLng) extent.maxLng = lng;
        if (lat < extent.minLat) extent.minLat = lat;
        if (lat > extent.maxLat) extent.maxLat = lat;
        if (typeof z === 'number') {
            if (z < extent.minZ) extent.minZ = z;
            if (z > extent.maxZ) extent.maxZ = z;
        }
        return;
    }
    for (const item of coords) {
        extendExtentByCoords(extent, item);
    }
}

/** 用 geometry 更新范围（支持 GeometryCollection） */
function extendExtentByGeometry(extent, geometry) {
    if (!geometry) return;
    if (geometry.type === 'GeometryCollection' && Array.isArray(geometry.geometries)) {
        for (const sub of geometry.geometries) extendExtentByGeometry(extent, sub);
        return;
    }
    if (Array.isArray(geometry.coordinates)) {
        extendExtentByCoords(extent, geometry.coordinates);
    }
}

/** 判断输出 bbox 的维度：原 bbox 6 个元素为 3D，否则 2D */
function getBboxDims(origBbox) {
    return Array.isArray(origBbox) && origBbox.length >= 6 ? 3 : 2;
}

/**
 * 范围对象转为 bbox 数组
 * @returns {number[]|null} 无有效坐标时返回 null
 */
function extentToBbox(extent, dims = 2) {
    if (extent.minLng === Infinity || extent.minLat === Infinity) return null;
    const bbox = [extent.minLng, extent.minLat, extent.maxLng, extent.maxLat];
    if (dims === 3 && extent.minZ !== Infinity) bbox.push(extent.minZ, extent.maxZ);
    return bbox;
}

/**
 * 根据 feature 列表重算 bbox（内存模式用）
 * @param {Array}    features feature 数组
 * @param {number[]} origBbox 原始 bbox，仅用于确定输出维度（2D/3D）
 * @returns {number[]|null}
 */
function recomputeBbox(features, origBbox) {
    const extent = createExtent();
    if (Array.isArray(features)) {
        for (const feature of features) {
            extendExtentByGeometry(extent, feature && feature.geometry);
        }
    }
    return extentToBbox(extent, getBboxDims(origBbox));
}

// ==================== properties 处理 ====================

/** properties 中需要保留的字段，其余丢弃 */
const KEEP_PROPERTIES = ['boundary_type'];// 'boundary_type', 'feature_type'

/**
 * 从原 properties 中提取需要保留的字段
 * @param {object} props 原 properties 对象
 * @returns {object} 只含保留字段的新对象（保留字段按 KEEP_PROPERTIES 顺序输出）
 */
function pickKeepProperties(props) {
    const result = {};
    if (props && typeof props === 'object') {
        for (const key of KEEP_PROPERTIES) {
            if (props[key] !== undefined) {
                result[key] = props[key];
            }
        }
    }
    return result;
}

/** 需要按 properties.feature_type 过滤掉的取值清单 */
const EXCLUDE_FEATURE_TYPES = ['lane_centerline'];

/** 判断 feature 是否命中 feature_type 排除清单 */
function isExcludedFeatureType(feature) {
    const type = feature && feature.properties && feature.properties.feature_type;
    return EXCLUDE_FEATURE_TYPES.includes(type);
}

// ==================== 首个 feature 的 properties 补齐 ====================

/** 首个 feature 缺失字段的填充值 */
const EMPTY_PROPERTY_VALUE = '';

/**
 * 按 KEEP_PROPERTIES 补齐首个 feature 的 properties：有原值取原值，缺失（undefined / null）填 ''
 * @param {object} properties 待补齐的 properties 对象
 */
function fillKeepProperties(properties) {
    if (!properties || typeof properties !== 'object') return;
    for (const key of KEEP_PROPERTIES) {
        if (properties[key] === undefined || properties[key] === null) {
            properties[key] = EMPTY_PROPERTY_VALUE;
        }
    }
}

/** 内存模式：给第一个 feature 补齐全量 KEEP_PROPERTIES 字段 */
function fillFirstFeatureProperties(features) {
    if (!Array.isArray(features) || features.length === 0) return;
    const first = features[0];
    if (!first.properties || typeof first.properties !== 'object') {
        first.properties = {};
    }
    fillKeepProperties(first.properties);
}

// 坐标系信息（WGS84 / EPSG:4326）
const CRS = {
    type: 'name',
    properties: {
        name: 'urn:ogc:def:crs:EPSG::4326'
    }
};

// 坐标系信息（GCJ-02，高德/腾讯地图）
// 注意：GCJ-02 没有官方 EPSG 编码，下面的自定义 URN 不是合法的 OGC CRS URN，
// WMS/GeoServer 等严格解析器会报 "Error parsing urn:ogc:def:crs:GCJ-02 as crs id"。
// 因此默认不写这个值（见 applyCoordMetadata 的 crsMode），仅在显式指定 --crs=gcj02 时使用。
const CRS_GCJ02 = {
    type: 'name',
    properties: {
        name: 'urn:ogc:def:crs:GCJ-02'
    }
};

/**
 * 判断 crs 是否为 WMS/GeoServer 能解析的标准 EPSG URN
 * 合法形式：urn:ogc:def:crs:EPSG::4326 或 urn:ogc:def:crs:EPSG:6.6:4326
 * @param {object} crs GeoJSON 顶层 crs 对象
 * @returns {boolean}
 */
function isValidEpsgCrs(crs) {
    const name = crs && crs.properties && crs.properties.name;
    return typeof name === 'string' && /^urn:ogc:def:crs:EPSG:/.test(name);
}

/**
 * 修正顶层 crs 与 metadata，使其与实际数据保持一致
 * @param {object} topLevel      顶层 GeoJSON 对象（features 可为空数组）
 * @param {number} featureCount  实际输出的 feature 数量
 * @param {boolean} toGCJ02      坐标是否已转换为 GCJ-02
 * @param {string} crsMode       输出 crs 模式：
 *                               'epsg4326'（默认）→ 写标准 EPSG:4326 URN，WMS/GeoServer 可解析
 *                               'gcj02'           → 写自定义 GCJ-02 URN（WMS 会解析失败，仅作标注）
 *                               'none'            → 不输出 crs 字段（RFC 7946 推荐，读取端默认按 4326 处理）
 */
function applyCoordMetadata(topLevel, featureCount, toGCJ02, crsMode = 'epsg4326') {
    // 1. 处理 crs：保证 WMS 可解析
    if (crsMode === 'none') {
        delete topLevel.crs;
    } else if (crsMode === 'gcj02') {
        topLevel.crs = CRS_GCJ02;
    } else if (!isValidEpsgCrs(topLevel.crs)) {
        // 已在用标准 EPSG URN 则保留，否则统一改写为 EPSG:4326
        topLevel.crs = CRS;
    }

    // 2. 更新 metadata 中的坐标系与要素数量
    //    坐标系真实信息记录在自定义的 metadata 字段里（解析器会忽略，不影响 WMS）
    if (topLevel.metadata && typeof topLevel.metadata === 'object') {
        topLevel.metadata.feature_count = featureCount;
        if (toGCJ02) {
            topLevel.metadata.coordinate_system = 'GCJ-02';
        }
    }
}

// ==================== 坐标转换：WGS-84 -> GCJ-02（高德/腾讯地图） ====================

const PI = Math.PI;
const A = 6378245.0;               // 克拉索夫斯基椭球长半轴
const EE = 0.00669342162296594323; // 椭球偏心率平方

/** 判断坐标是否在中国境外，境外坐标不做偏移 */
function outOfChina(lng, lat) {
    return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(y * PI) + 40.0 * Math.sin(y / 3.0 * PI)) * 2.0 / 3.0;
    ret += (160.0 * Math.sin(y / 12.0 * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0 / 3.0;
    return ret;
}

function transformLng(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(x * PI) + 40.0 * Math.sin(x / 3.0 * PI)) * 2.0 / 3.0;
    ret += (150.0 * Math.sin(x / 12.0 * PI) + 300.0 * Math.sin(x / 30.0 * PI)) * 2.0 / 3.0;
    return ret;
}

/**
 * WGS-84 转 GCJ-02（火星坐标系，高德/腾讯地图使用）
 * @param {number} lng 经度
 * @param {number} lat 纬度
 * @returns {[number, number]} 转换后的 [lng, lat]
 */
function wgs84ToGcj02(lng, lat) {
    if (outOfChina(lng, lat)) return [lng, lat];
    let dLat = transformLat(lng - 105.0, lat - 35.0);
    let dLng = transformLng(lng - 105.0, lat - 35.0);
    const radLat = (lat / 180.0) * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
    dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
    return [lng + dLng, lat + dLat];
}

/**
 * 递归转换 GeoJSON 坐标数组（支持 Point / LineString / Polygon / Multi*，保留 z 值）
 * @param {Array} coords 坐标数组
 * @returns {Array} 转换后的坐标数组
 */
function convertCoordsToGcj02(coords) {
    if (!Array.isArray(coords) || coords.length === 0) return coords;
    // 叶子坐标：[lng, lat] 或 [lng, lat, z]
    if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
        const [lng, lat] = wgs84ToGcj02(coords[0], coords[1]);
        return coords.length > 2 ? [lng, lat, ...coords.slice(2)] : [lng, lat];
    }
    return coords.map(convertCoordsToGcj02);
}

/**
 * 转换一个 geometry 的坐标（含 GeometryCollection）
 * @param {object} geometry GeoJSON geometry 对象
 * @returns {object} 转换后的 geometry
 */
function convertGeometryToGcj02(geometry) {
    if (!geometry) return geometry;
    if (geometry.type === 'GeometryCollection') {
        if (Array.isArray(geometry.geometries)) {
            geometry.geometries = geometry.geometries.map(convertGeometryToGcj02);
        }
        return geometry;
    }
    if (Array.isArray(geometry.coordinates)) {
        geometry.coordinates = convertCoordsToGcj02(geometry.coordinates);
    }
    return geometry;
}

/**
 * 递归去除坐标中的 z 值，只保留 [x, y]
 * @param {Array} coords 坐标数组
 * @returns {Array} 去 z 后的坐标数组
 */
function stripZFromCoords(coords) {
    if (!Array.isArray(coords) || coords.length === 0) return coords;
    if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
        return coords.length > 2 ? [coords[0], coords[1]] : coords;
    }
    return coords.map(stripZFromCoords);
}

/** 去除 geometry 中的所有 z 坐标（支持 GeometryCollection） */
function stripZFromGeometry(geometry) {
    if (!geometry) return geometry;
    if (geometry.type === 'GeometryCollection' && Array.isArray(geometry.geometries)) {
        geometry.geometries = geometry.geometries.map(stripZFromGeometry);
        return geometry;
    }
    if (Array.isArray(geometry.coordinates)) {
        geometry.coordinates = stripZFromCoords(geometry.coordinates);
    }
    return geometry;
}

/**
 * 处理 GeoJSON：
 * 1. 按 needs 过滤 feature：geometry.type 为 Point（默认不过滤，需 options.removePoints 传 true）；properties.feature_type 命中 EXCLUDE_FEATURE_TYPES（默认 lane_centerline）
 * 2. properties 仅保留 boundary_color、boundary_type、feature_type 字段，其余丢弃
 * 3. 坐标转换 WGS-84 -> GCJ-02（可通过 options.toGCJ02 关闭），并去除 z 坐标只保留 x、y
 * 4. 按几何类型排序（面→线→点）
 * 5. 首个 feature 的 properties 按 KEEP_PROPERTIES 补齐（有原值取原值，缺失填 EMPTY_PROPERTY_VALUE）
 * 6. 若原始数据含顶层 bbox，则按实际输出的要素重算（过滤点位、坐标转换后范围会变化）
 * 7. 修正 crs（GCJ-02 / EPSG:4326）与 metadata（坐标系、要素数量）
 * @param {string} inputFile  输入 GeoJSON 文件路径
 * @param {string} outputFile 输出文件路径（若省略则打印到控制台）
 * @param {object} options    可选配置
 * @param {boolean} options.pretty       是否格式化输出 JSON（默认 true）
 * @param {boolean} options.removePoints 是否过滤 Point feature（默认 false，传 true 才过滤）
 * @param {boolean} options.toGCJ02      是否把 WGS-84 转为 GCJ-02（默认 true）
 * @param {string} options.crs           输出 crs 模式：epsg4326（默认）| gcj02 | none
 * @returns {Promise<void>}
 */
async function processGeoJSON(inputFile, outputFile, options = { pretty: true, removePoints: false, toGCJ02: true }) {
    try {
        const rawData = await fs.promises.readFile(inputFile, 'utf8');
        let geoJson = JSON.parse(rawData);
        const pretty = options.pretty !== false;
        const toGCJ02 = options.toGCJ02 !== false;
        const crsMode = options.crs || 'epsg4326';

        // 只对 FeatureCollection 进行处理
        if (geoJson.type === 'FeatureCollection' && Array.isArray(geoJson.features)) {

            // 2. 过滤 geometry.type 为 Point 的 feature（默认不过滤，需显式开启）
            if (options.removePoints === true) {
                const beforeCount = geoJson.features.length;
                geoJson.features = geoJson.features.filter(
                    (feature) => !(feature.geometry && feature.geometry.type === 'Point')
                );
                const removedCount = beforeCount - geoJson.features.length;
                if (removedCount > 0) {
                    console.log(`🗑️ 已过滤 ${removedCount} 个 Point feature（剩余 ${geoJson.features.length} 个）`);
                }
            }
            // 2.1 过滤 properties.feature_type 命中排除清单的 feature
            if (EXCLUDE_FEATURE_TYPES.length > 0) {
                const beforeCount = geoJson.features.length;
                geoJson.features = geoJson.features.filter((feature) => !isExcludedFeatureType(feature));
                const excludedCount = beforeCount - geoJson.features.length;
                if (excludedCount > 0) {
                    console.log(`🗑️ 已过滤 ${excludedCount} 个 feature_type 为 ${EXCLUDE_FEATURE_TYPES.join('/')} 的 feature（剩余 ${geoJson.features.length} 个）`);
                }
            }
            // 3. properties 仅保留 boundary_color、boundary_type、feature_type 字段
            for (const feature of geoJson.features) {
                feature.properties = pickKeepProperties(feature.properties);
            }
            // 4. 去除 z 坐标，按需做 WGS-84 -> GCJ-02 转换
            for (const feature of geoJson.features) {
                stripZFromGeometry(feature.geometry);
                if (toGCJ02) {
                    convertGeometryToGcj02(feature.geometry);
                }
            }
            // 5. 按几何类型排序（面→线→点）
            geoJson.features = sortFeaturesByGeometry(geoJson.features);
        } else if (geoJson.type === 'Feature') {
            // 单个 Feature：若本身是 Point 则被过滤后无内容可输出
            if (options.removePoints === true && geoJson.geometry && geoJson.geometry.type === 'Point') {
                throw new Error('输入的是单个 Point feature，过滤后没有内容可输出');
            }
            if (isExcludedFeatureType(geoJson)) {
                throw new Error(`输入的是单个 feature_type 为 ${geoJson.properties.feature_type} 的 feature，过滤后没有内容可输出`);
            }
            geoJson.properties = pickKeepProperties(geoJson.properties);
            delete geoJson.id;
            stripZFromGeometry(geoJson.geometry);
            if (toGCJ02) {
                convertGeometryToGcj02(geoJson.geometry);
            }
        } else {
            throw new Error('输入的 GeoJSON 不是 FeatureCollection 或 Feature 类型');
        }

        // 首个 feature 按 KEEP_PROPERTIES 补齐字段（有原值则保留）
        fillFirstFeatureProperties(geoJson.type === 'FeatureCollection' ? geoJson.features : [geoJson]);

        // 6. 若原始数据含顶层 bbox，则按实际输出的要素重算
        if (Array.isArray(geoJson.bbox)) {
            const newBbox = recomputeBbox(
                geoJson.type === 'FeatureCollection' ? geoJson.features : [geoJson],
                geoJson.bbox
            );
            if (newBbox) {
                geoJson.bbox = newBbox;
            } else {
                delete geoJson.bbox; // 没有有效坐标时不输出 bbox
            }
        }

        // 7. 修正 crs 与 metadata，使其与转换后的数据一致
        const featureCount = Array.isArray(geoJson.features) ? geoJson.features.length : 1;
        applyCoordMetadata(geoJson, featureCount, toGCJ02, crsMode);

        const jsonStr = pretty
            ? stringifyPretty(geoJson)
            : JSON.stringify(geoJson);

        if (outputFile) {
            const dir = path.dirname(outputFile);
            await fs.promises.mkdir(dir, { recursive: true });
            await fs.promises.writeFile(outputFile, jsonStr, 'utf8');
            console.log(`✅ 处理完成，结果保存至：${outputFile}`);
        } else {
            console.log(jsonStr);
        }
    } catch (err) {
        console.error('❌ 处理失败:', err.message);
        process.exitCode = 1;
    }
}

// ==================== 流式处理（适合大文件） ====================

/**
 * 根据几何类型返回桶名，用于流式处理时分组，保持“面→线→点/其他”的顺序
 */
function getGeometryBucket(feature) {
    if (!feature.geometry || !feature.geometry.type) return 'other';
    const type = feature.geometry.type;
    if (type === 'Polygon' || type === 'MultiPolygon') return 'polygon';
    if (type === 'LineString' || type === 'MultiLineString') return 'line';
    return 'other';
}

/**
 * 带背压的写入：当缓冲区满时等待 drain，避免内存堆积
 */
function writeChunk(stream, data) {
    return new Promise((resolve, reject) => {
        if (stream.write(data)) return resolve();
        const onDrain = () => {
            stream.removeListener('error', onError);
            resolve();
        };
        const onError = (err) => {
            stream.removeListener('drain', onDrain);
            reject(err);
        };
        stream.once('drain', onDrain);
        stream.once('error', onError);
    });
}

/**
 * 流式扫描 FeatureCollection 文本，逐块提取 features 数组中的每个 Feature 原始 JSON 文本。
 * 通过状态机跟踪“字符串 / 转义 / 括号深度”，内存占用只与单个 feature 的大小相关，
 * 而不是整个文件大小（避免一次性读入 100MB+ 导致内存暴涨）。
 */
class FeatureCollectionScanner {
    constructor(onFeature) {
        this.onFeature = onFeature;
        this.phase = 'head';     // head -> array -> done
        this.headText = '';
        this.headPrefix = null;  // "features": 之前的文本（含 "features":，不含 '['）
        this.tailText = '';      // features 数组 ']' 之后的文本
        this.inString = false;
        this.escaped = false;
        this.depth = 0;
        this.current = '';
        this.started = false;
        this.segmentStart = 0;
    }

    write(chunk) {
        if (this.phase === 'done') {
            this.tailText += chunk;
            return;
        }
        if (this.phase === 'head') {
            this.headText += chunk;
            const m = /"features"\s*:\s*\[/.exec(this.headText);
            if (!m) {
                // 顶层元数据很小；若异常增长则说明不是 FeatureCollection
                if (this.headText.length > 10 * 1024 * 1024) {
                    throw new Error('未找到 features 数组，输入可能不是有效的 FeatureCollection');
                }
                return;
            }
            const bracketIndex = m.index + m[0].length - 1; // '[' 的下标
            this.headPrefix = this.headText.slice(0, bracketIndex);
            const rest = this.headText.slice(bracketIndex + 1);
            this.headText = '';
            this.phase = 'array';
            this._scanArray(rest);
            return;
        }
        this._scanArray(chunk);
    }

    _scanArray(text) {
        const len = text.length;
        let i = 0;
        while (i < len) {
            if (!this.started) {
                const ch = text[i];
                if (ch === '{') {
                    this.started = true;
                    this.depth = 1;
                    this.inString = false;
                    this.escaped = false;
                    this.segmentStart = i;
                    i++;
                    continue;
                }
                if (ch === ']') {
                    this.phase = 'done';
                    this.tailText = text.slice(i + 1);
                    return;
                }
                i++;
                continue;
            }

            const ch = text[i];
            if (this.escaped) {
                this.escaped = false;
            } else if (ch === '\\') {
                this.escaped = true;
            } else if (ch === '"') {
                this.inString = !this.inString;
            } else if (!this.inString) {
                if (ch === '{' || ch === '[') {
                    this.depth++;
                } else if (ch === '}' || ch === ']') {
                    this.depth--;
                    if (this.depth === 0) {
                        this.current += text.slice(this.segmentStart, i + 1);
                        const raw = this.current;
                        this.current = '';
                        this.started = false;
                        this.segmentStart = i + 1;
                        this.onFeature(raw);
                    }
                }
            }
            i++;
        }
        if (this.started) {
            this.current += text.slice(this.segmentStart);
            this.segmentStart = 0;
        }
    }

    /** 用扫描到的首尾文本重建顶层对象（features 置为空数组） */
    getTopLevel() {
        if (this.headPrefix === null) {
            throw new Error('未找到 features 数组，输入可能不是有效的 FeatureCollection');
        }
        return JSON.parse(this.headPrefix + '[]' + this.tailText);
    }
}

/**
 * 流式处理 GeoJSON（适合大文件，内存占用恒定）：
 * 1. 逐块解析，逐 feature 处理，不把整个文件读进内存
 * 2. properties 仅保留 boundary_color、boundary_type、feature_type，删除 feature 级 id；过滤 feature_type 命中 EXCLUDE_FEATURE_TYPES 的 feature（默认 lane_centerline），Point 默认不过滤
 * 3. 坐标转换 WGS-84 -> GCJ-02（可通过 options.toGCJ02 关闭），并去除 z 坐标只保留 x、y
 * 4. 借助临时桶文件按“面→线→其他”分组，保证输出顺序
 * 5. 首个输出的 feature 的 properties 按 KEEP_PROPERTIES 补齐（有原值取原值，缺失填 EMPTY_PROPERTY_VALUE）
 * 6. 若原始数据含顶层 bbox，则按实际输出的要素重算（过滤点位、坐标转换后范围会变化）
 * 7. 修正 crs（GCJ-02 / EPSG:4326）与 metadata（坐标系、要素数量）
 * @param {string} inputFile  输入 GeoJSON 文件路径
 * @param {string} outputFile 输出文件路径（流式处理必须指定）
 * @param {object} options    可选配置
 * @param {boolean} options.pretty       是否格式化输出 JSON（默认 true）
 * @param {boolean} options.removePoints 是否过滤 Point feature（默认 false，传 true 才过滤）
 * @param {boolean} options.toGCJ02      是否把 WGS-84 转为 GCJ-02（默认 true）
 * @param {string} options.crs           输出 crs 模式：epsg4326（默认）| gcj02 | none
 * @returns {Promise<void>}
 */
async function processGeoJSONStream(inputFile, outputFile, options = { pretty: true, removePoints: false, toGCJ02: true }) {
    let tmpDir;
    try {
        if (!outputFile) {
            throw new Error('流式处理必须指定输出文件路径');
        }
        tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'geojson-stream-'));
        const bucketPaths = {
            polygon: path.join(tmpDir, 'polygon.ndjson'),
            line: path.join(tmpDir, 'line.ndjson'),
            other: path.join(tmpDir, 'other.ndjson'),
        };
        const bucketStreams = {
            polygon: createWriteStream(bucketPaths.polygon),
            line: createWriteStream(bucketPaths.line),
            other: createWriteStream(bucketPaths.other),
        };

        let removedCount = 0;
        let excludedCount = 0; // feature_type 命中排除清单的数量
        let keptCount = 0;
        const extent = createExtent(); // 累计实际输出要素的坐标范围，用于重算 bbox
        const pending = []; // 当前 chunk 提取出的原始 feature 文本
        const scanner = new FeatureCollectionScanner((raw) => pending.push(raw));

        const input = createReadStream(inputFile, { encoding: 'utf8', highWaterMark: 4 * 1024 * 1024 });
        for await (const chunk of input) {
            scanner.write(chunk);
            for (const raw of pending) {
                let feature;
                try {
                    feature = JSON.parse(raw);
                } catch (e) {
                    continue; // 跳过无法解析的片段
                }
                if (isExcludedFeatureType(feature)) {
                    excludedCount++;
                    continue;
                }
                if (options.removePoints === true && feature.geometry && feature.geometry.type === 'Point') {
                    removedCount++;
                    continue;
                }
                feature.properties = pickKeepProperties(feature.properties);
                stripZFromGeometry(feature.geometry); // 输出仅保留 x、y 坐标
                if (options.toGCJ02 !== false) {
                    convertGeometryToGcj02(feature.geometry);
                }
                extendExtentByGeometry(extent, feature.geometry); // 坐标转换后再统计范围
                await writeChunk(bucketStreams[getGeometryBucket(feature)], JSON.stringify(feature) + '\n');
                keptCount++;
            }
            pending.length = 0;
        }

        // 关闭桶文件
        await Promise.all(Object.values(bucketStreams).map((s) => new Promise((resolve, reject) => {
            s.end();
            s.once('finish', resolve);
            s.once('error', reject);
        })));

        // 组装最终输出
        const topLevel = scanner.getTopLevel();
        const toGCJ02 = options.toGCJ02 !== false;
        const crsMode = options.crs || 'epsg4326';
        // 修正 crs 与 metadata（feature_count 为实际保留数量）
        applyCoordMetadata(topLevel, keptCount, toGCJ02, crsMode);
        // 若原始数据含顶层 bbox，则按实际输出的要素重算
        if (Array.isArray(topLevel.bbox)) {
            const newBbox = extentToBbox(extent, getBboxDims(topLevel.bbox));
            if (newBbox) {
                topLevel.bbox = newBbox;
            } else {
                delete topLevel.bbox; // 没有有效坐标时不输出 bbox
            }
        }
        delete topLevel.features;

        const dir = path.dirname(outputFile);
        await fs.promises.mkdir(dir, { recursive: true });
        const out = createWriteStream(outputFile);
        const pretty = options.pretty !== false;
        const hasMeta = Object.keys(topLevel).length > 0;

        let headPart;
        if (pretty) {
            headPart = hasMeta
                ? stringifyPretty(topLevel).slice(0, -1) + ',\n  "features":[\n'
                : '{\n  "features":[\n';
        } else {
            headPart = hasMeta
                ? JSON.stringify(topLevel).slice(0, -1) + ',"features":['
                : '{"features":[';
        }
        await writeChunk(out, headPart);

        let first = true;
        for (const key of ['polygon', 'line', 'other']) {
            const rl = readline.createInterface({
                input: createReadStream(bucketPaths[key], { encoding: 'utf8' }),
                crlfDelay: Infinity,
            });
            for await (const line of rl) {
                if (!line.trim()) continue;
                const feature = JSON.parse(line);
                if (first) {
                    // 首个输出的 feature：按 KEEP_PROPERTIES 补齐字段（有原值则保留）
                    if (!feature.properties || typeof feature.properties !== 'object') {
                        feature.properties = {};
                    }
                    fillKeepProperties(feature.properties);
                }
                if (pretty) {
                    const featStr = stringifyPretty(feature)
                        .split('\n')
                        .map((l) => '    ' + l)
                        .join('\n');
                    await writeChunk(out, (first ? '' : ',\n') + featStr);
                } else {
                    await writeChunk(out, (first ? '' : ',') + JSON.stringify(feature));
                }
                first = false;
            }
        }
        await writeChunk(out, pretty ? '\n  ]\n}\n' : ']}');
        out.end();
        await once(out, 'finish');

        if (excludedCount > 0) {
            console.log(`🗑️ 已过滤 ${excludedCount} 个 feature_type 为 ${EXCLUDE_FEATURE_TYPES.join('/')} 的 feature（剩余 ${keptCount} 个）`);
        }
        if (removedCount > 0) {
            console.log(`🗑️ 已过滤 ${removedCount} 个 Point feature（剩余 ${keptCount} 个）`);
        }
        console.log(`✅ 流式处理完成，结果保存至：${outputFile}`);
    } catch (err) {
        console.error('❌ 流式处理失败:', err.message);
        process.exitCode = 1;
    } finally {
        if (tmpDir) {
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    }
}

// 命令行入口
if (require.main === module) {
    const useStream = process.argv.includes('--stream');
    const keepWgs84 = process.argv.includes('--wgs84'); // 保留 WGS-84，不做 GCJ-02 转换
    const removePoints = process.argv.includes('--remove-points'); // 过滤 Point feature（默认不过滤）
    const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    if (args.length < 1) {
        console.error('用法: node processGeoJSON.js <输入文件> [输出文件] [--stream] [--wgs84] [--remove-points] [--crs=epsg4326|gcj02|none]');
        console.error('示例: node processGeoJSON.js input.geojson output.geojson');
        console.error('说明: --stream 使用流式处理（内存恒定），适合大文件');
        console.error('      --wgs84  保留 WGS-84 坐标；默认转换为 GCJ-02（高德地图）');
        console.error('      --remove-points  过滤 Point feature；默认保留 Point');
        console.error('      --crs    输出 crs 字段，默认 epsg4326（WMS 可解析）');
        console.error('               epsg4326 = urn:ogc:def:crs:EPSG::4326');
        console.error('               gcj02    = urn:ogc:def:crs:GCJ-02（自定义 URN，WMS 会解析失败）');
        console.error('               none     = 不输出 crs 字段');
        process.exit(1);
    }
    const [input, output] = args;
    const STREAM_THRESHOLD = 50 * 1024 * 1024; // 50MB 以上自动流式处理
    const size = fs.existsSync(input) ? fs.statSync(input).size : 0;

    const crsArg = process.argv.find((a) => a.startsWith('--crs='));
    const CRS_MODES = ['epsg4326', 'gcj02', 'none'];
    let crsMode = crsArg ? crsArg.slice('--crs='.length).toLowerCase() : 'epsg4326';
    if (!CRS_MODES.includes(crsMode)) {
        console.error(`⚠️ 未知的 --crs 取值：${crsMode}，已回退为 epsg4326（可选：${CRS_MODES.join(' | ')}）`);
        crsMode = 'epsg4326';
    }
    const options = { toGCJ02: !keepWgs84, crs: crsMode, removePoints };

    if (useStream || size >= STREAM_THRESHOLD) {
        if (!useStream && size >= STREAM_THRESHOLD) {
            console.log(`ℹ️ 文件 ${(size / 1024 / 1024).toFixed(1)}MB 超过 50MB，自动使用流式处理`);
        }
        processGeoJSONStream(input, output, options);
    } else {
        processGeoJSON(input, output, options);
    }
}

module.exports = processGeoJSON;
module.exports.processGeoJSON = processGeoJSON;
module.exports.processGeoJSONStream = processGeoJSONStream;
module.exports.wgs84ToGcj02 = wgs84ToGcj02;
module.exports.convertGeometryToGcj02 = convertGeometryToGcj02;