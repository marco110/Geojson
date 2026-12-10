# processGeoJSON.js

处理 GeoJSON 的 Node.js 脚本：清洗要素、过滤点位、转换坐标系，输出一份可直接发布 WMS 或叠加到高德地图的文件。

## 作用

按顺序完成以下处理：

1. **按需过滤要素** —— `properties.feature_type` 命中 `EXCLUDE_FEATURE_TYPES`（默认 `lane_centerline`）的 feature **默认移除**；`geometry.type` 为 `Point` 的 feature **默认保留**，需要移除时加 `--remove-points`（模块调用传 `removePoints: true`）
2. **精简 properties** —— 每个 feature 的 `properties` **只保留 `KEEP_PROPERTIES` 中的字段**（当前为 `['boundary_type']`），其余全部丢弃；feature 级 `id` 的删除**仅在流式模式生效**，内存模式保留 `id`
3. **坐标转换与降维** —— WGS-84 → GCJ-02（火星坐标系，高德/腾讯地图使用），可通过 `--wgs84` 关闭；同时去除 z 坐标，只保留 x、y
4. **按几何类型排序** —— 面（Polygon/MultiPolygon）→ 线（LineString/MultiLineString）→ 其他，保证面渲染在底层
5. **首个 feature 的 properties 按 `KEEP_PROPERTIES` 补齐** —— 已有字段取原值，缺失（无该字段、值为 `undefined` 或 `null`）填 `''`（见 `EMPTY_PROPERTY_VALUE`），其余 feature 不受影响；两种方式结果一致
6. **保留并重算顶层 bbox** —— 原始数据含 `bbox` 时按实际输出的要素重算（过滤点位、坐标转换后范围会变化）；原始数据没有 `bbox` 则输出也不新增
7. **修正 crs 与 metadata** —— 输出 WMS 可解析的标准 `crs`，并同步 `metadata` 中的坐标系与要素数量

## 环境要求

- Node.js **16+**（用到 `fs.promises.rm`、`readline` 异步迭代等）
- 无任何第三方依赖，全部使用 Node 内置模块

## 命令行用法

```bash
node processGeoJSON.js <输入文件> [输出文件] [选项]
```

### 参数

| 参数 | 说明 |
|---|---|
| `<输入文件>` | 必填，源 GeoJSON 路径（FeatureCollection 或单个 Feature） |
| `[输出文件]` | 可选。省略时结果打印到控制台（仅内存模式；**流式模式必须指定**） |

### 选项

| 选项 | 默认值 | 说明 |
|---|---|---|
| `--stream` | 关闭 | 强制使用流式处理。文件 **≥ 50MB** 时会自动启用 |
| `--wgs84` | 关闭 | 保留 WGS-84 坐标，不做 GCJ-02 转换 |
| `--remove-points` | 关闭 | 过滤 Point 要素；**默认保留 Point** |
| `--crs=<值>` | `epsg4326` | 输出 `crs` 字段的模式，取值见下表 |

`--crs` 取值：

| 取值 | 输出 | 适用场景 |
|---|---|---|
| `epsg4326`（默认） | `urn:ogc:def:crs:EPSG::4326` | WMS / GeoServer 可正常解析 |
| `gcj02` | `urn:ogc:def:crs:GCJ-02` | 自定义 URN，**WMS 会解析失败**，仅作标注 |
| `none` | 不输出 `crs` 字段 | RFC 7946 推荐，读取端默认按 EPSG:4326 处理 |

> 若输入中已有的 `crs` 是标准 EPSG URN 则保留，否则（含非法的 `GCJ-02` URN）统一改写为 `EPSG:4326`。

### 示例

```bash
# 常规：转 GCJ-02，输出可直接被 WMS 解析的文件
node processGeoJSON.js origin/origin.geojson output/format.geojson

# 保留 WGS-84 坐标，且不输出 crs 字段
node processGeoJSON.js origin/origin.geojson output/wgs84.geojson --wgs84 --crs=none

# 需要移除 Point 要素时才加 --remove-points
node processGeoJSON.js origin/origin.geojson output/format.geojson --remove-points

# 大文件，强制流式处理（内存占用恒定）
node processGeoJSON.js big.geojson output/big_out.geojson --stream
```

## 作为模块使用

```js
const {
    processGeoJSON,          // 内存模式
    processGeoJSONStream,    // 流式模式
    wgs84ToGcj02,            // 单点坐标转换 [lng, lat] -> [lng, lat]
    convertGeometryToGcj02,  // 整个 geometry 对象转换
} = require('./processGeoJSON.js');

await processGeoJSON('input.geojson', 'output.geojson', {
    pretty: true,        // 格式化输出，默认 true
    removePoints: true,  // 过滤 Point feature，默认 false（保留 Point）
    toGCJ02: true,       // WGS-84 -> GCJ-02，默认 true
    crs: 'epsg4326',     // 'epsg4326' | 'gcj02' | 'none'，默认 epsg4326
});
```

## 两种处理模式

| | 内存模式 `processGeoJSON` | 流式模式 `processGeoJSONStream` |
|---|---|---|
| 触发条件 | 文件 < 50MB（默认） | `--stream` 或文件 ≥ 50MB |
| 内存占用 | 与文件大小成正比（整份 JSON 载入） | 恒定，逐块解析逐个 feature 处理 |
| 输出文件 | 可省略（打印到控制台） | 必须指定 |
| 排序方式 | `sortFeaturesByGeometry` 数组排序 | 写入 `polygon` / `line` / `other` 三个临时桶文件后顺序拼接 |

流式模式的临时桶文件创建在系统临时目录（`os.tmpdir()`），处理结束后自动清理。

## 输出说明

输出的 feature 结构（`properties` 只保留 `KEEP_PROPERTIES` 中的字段，第一个 feature 再补齐空值）：

格式化输出使用 2 空格缩进，但**冒号后不加空格**（`"key":"value"`，不是 `"key": value`）；两种方式一致。

```json
{
  "type": "Feature",
  "geometry": { "type": "Polygon", "coordinates": [...] },
  "properties": { "boundary_type": "" }
}
```

第一个 feature 的 `properties` 一定包含 `KEEP_PROPERTIES` 的全部字段：源数据有值就取原值，没有值就填 `''`。当前 `KEEP_PROPERTIES = ['boundary_type']`，而第一个 feature 自身没有该字段，所以输出为 `''`。其余 feature 同样包含这些字段，但缺失值由 `pickKeepProperties` 填的是 `null`——只有第一个 feature 会把 `null` 转成 `''`。

顶层会补充：

```json
"bbox": [120.7557080158519, 31.24363072562434, 120.76217484517805, 31.248556401226093],
"crs": { "type": "name", "properties": { "name": "urn:ogc:def:crs:EPSG::4326" } },
"metadata": { "feature_count": 427, "coordinate_system": "GCJ-02" }
```

- `bbox`：仅当原始数据含顶层 `bbox` 时输出，格式为 `[minLng, minLat, maxLng, maxLat]`（原始为 6 元素时输出 3D 版本）。数值按**实际输出要素的坐标重算**，与输出的 `crs` / 坐标系一致。
- `metadata.feature_count`：过滤后实际保留的数量。
- `metadata.coordinate_system`：坐标系真实信息（转换器会忽略自定义 metadata，不影响 WMS 解析）。

## 注意事项

- **数据不可逆**：`properties` 只保留 `KEEP_PROPERTIES` 中的字段，其余丢弃；`id` 在流式模式下被删除；首个 feature 会被补入空字段（`EMPTY_PROPERTY_VALUE`，固定为 `''`）。请保留原始文件。
- **feature_type 排除清单**：在 `EXCLUDE_FEATURE_TYPES` 常量中维护（默认 `['lane_centerline']`），命中的 feature 会被移除，`metadata.feature_count` 与 `bbox` 均按移除后的实际要素统计。
- **只输出 x、y**：所有坐标点统一为 `[x, y]`，`--wgs84` 模式同样去 z；顶层 `bbox` 也按 2D 统计（4 个元素）。
- **不要重复转换**：对已转 GCJ-02 的文件再次运行默认模式会造成二次偏移，请加 `--wgs84`。
- **WMS 无法表达 GCJ-02**：GeoServer 只认 EPSG 标准坐标系。声明 `EPSG:4326` 的 GCJ-02 数据叠加到**高德底图**时正好对齐；若叠加到 WGS-84 / 天地图 / OSM 底图会出现几百米偏移，此时应另出一份 `--wgs84` 数据。
- **境外坐标不偏移**：`outOfChina()` 判定在中国境外的坐标不做 GCJ-02 转换。
- **bbox 是重算而非照搬**：过滤 Point 与 GCJ-02 偏移都会改变实际范围，直接沿用原 `bbox` 会导致范围偏小或偏移，因此按输出要素重新统计；若没有有效坐标则不输出 `bbox`。
- **两种模式对 id 的处理不一致**：内存模式保留 feature 级 `id`，流式模式删除。命令行对 <50MB 文件走内存模式（`id` 保留），≥50MB 或加了 `--stream` 走流式（`id` 删除）。
- **Point 默认保留**：两种方式（内存 / 流式）均默认**不过滤 Point**——内部以 `options.removePoints === true` 判定，只有显式开启（`--remove-points` 或 `removePoints: true`）才移除。作为模块调用时，不传该选项与传 `false` 效果一致。
- **Point 不过滤时的输出顺序**：Point 会排在面、线之后（`Polygon → LineString → Point`），并且计入 `metadata.feature_count` 与 `bbox`。
