# 欧盟电池二维码护照（Battery DPP）系统

手机自带相机扫码 → 直接打开电池「数字产品护照」档案页；无需微信、无需任何 APP。
系统包含：公开档案页（DPP）、管理后台（多电池增删改查）、自动生成二维码、机器可读 JSON（`application/ld+json`）。

- 数据字段对齐 **欧盟电池法规 (EU) 2023/1542** 与 **ESPR 2024/1781 数字产品护照（DPP）** 要求（GTIN-14、制造商/进口商、规格、碳足迹、回收含量、材料组成、SVHC、报废处理等）。
- 公开档案页同时输出结构化数据，海关与海外客户用浏览器即可正常调取、打印、另存为 PDF。

> ⚠️ 重要合规说明：本系统是**数据结构与二维码/档案载体工具**，本身不替代合规审查。数据真实性、检测报告、CE/UN38.3 等仍由你方与授权机构出具；正式申报的 GTIN 须向中国物品编码中心（GS1）申请厂商识别代码。示例数据仅用于演示。

---

## 目录结构

```
battery-dpp/
├─ server.js       后端（Node 内置 http，仅依赖 qrcode）
├─ admin.html      管理后台（浏览器单页）
├─ data/db.json    数据文件（首次自带 1 条演示档案）
├─ package.json
├─ Dockerfile      可部署到任意海外 VPS/云主机
└─ README.md
```

## 一、本地先跑通（1 分钟）

需要本机已安装 Node.js 18+（没有就去 https://nodejs.org 下载 LTS 版）。

```bash
cd battery-dpp
npm install
npm start
```

浏览器打开：

- 管理后台：`http://localhost:3000/admin`
- 演示档案：`http://localhost:3000/p/smart-battery-001`

后台里每块电池会自动生成二维码和公开链接。**本地地址只能在你自己电脑/同一局域网访问**，要给全球客户扫码，需完成第二步部署。

---

## 二、部署到海外服务器（全球可访问，免费即可）

你没有域名也没关系：免费平台会给一个 `https://xxx.onrender.com` 的海外 HTTPS 地址，全球任意地区可访问，手机相机扫码直接打开。

### 推荐方案 A：Render.com（免费海外节点，最简单，约 10 分钟）

1. 打开 https://render.com ，用 GitHub 或邮箱注册（海外平台，无需备案）。
2. 把本项目上传到 GitHub 一个**公开或私有仓库**（只含 `battery-dpp` 文件夹内容）。
3. Render 控制台 → **New → Web Service** → 连接你的仓库。
4. 配置：
   - Build Command：`npm install`
   - Start Command：`npm start`
   - Runtime：Node（选 18 或 20）
5. 点 **Create Web Service**，等待部署完成，得到 `https://你的服务名.onrender.com`。
6. 打开 `https://你的服务名.onrender.com/admin`，新增电池、下载二维码，贴到电池标签即可。

> 免费版实例空闲会休眠、重启会**重置本地数据**（回到 `data/db.json` 的初始内容）。用于**演示/打样**没问题；正式商用请见下方「生产环境注意事项」。

### 方案 B：任意海外 VPS（云主机，用 Docker）

拿到一台海外 Linux 服务器（如 AWS Lightsail、Vultr、Hetzner、阿里云国际等，均有海外节点），SSH 登录后：

```bash
# 把本项目上传到服务器，进入 battery-dpp 目录后：
docker build -t battery-dpp .
docker run -d --name battery-dpp -p 80:3000 -v $(pwd)/data:/app/data --restart unless-stopped battery-dpp
```

`-v $(pwd)/data:/app/data` 把数据挂到宿主机，重启不丢数据。然后用 Nginx/Caddy 配一个域名 + HTTPS 即可。

### 方案 C：Cloudflare Pages + Workers（适合更懂技术、想要全球 CDN 加速）

后端 API 需改写为 Cloudflare Workers，本 README 不展开；优先用方案 A 或 B。

---

## 三、使用流程

1. 打开 `/admin` → 「新增电池」→ 填 DPP 字段（GTIN 可一键随机生成合法 14 位码）。
2. 保存后，页面出现「二维码 + 公开链接」。
3. 下载二维码 PNG，印在电池标签/包装上。
4. 客户/海关用**手机自带相机**扫码（或直接打开公开链接）→ 看到完整 DPP 档案。
5. 机器调取：公开档案页内嵌 `application/ld+json`，也可直接请求 `GET /api/batteries/:id` 拿 JSON。

---

## 四、API 摘要

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/batteries` | 档案列表（含 publicUrl、二维码地址） |
| POST | `/api/batteries` | 新建档案（JSON body） |
| GET | `/api/batteries/:id` | 单条档案（JSON） |
| PUT | `/api/batteries/:id` | 更新档案 |
| DELETE | `/api/batteries/:id` | 删除档案 |
| GET | `/api/batteries/:id/qr.png` | 二维码图片（PNG，指向公开档案） |
| GET | `/api/batteries/:id/qr.svg` | 二维码（SVG） |
| GET | `/p/:id` | 公开档案页（人看的 HTML） |

---

## 五、生产环境注意事项

1. **数据持久化**：免费托管重启会重置 `data/db.json`。正式商用请：挂载持久磁盘（Render/VPS 的 volume），或把存储换成 PostgreSQL（字段结构不变）。
2. **后台加登录**：`/admin` 目前无鉴权，公开部署前必须加账号密码（可加一个简单的 Basic Auth / 环境变量口令，或接你的账号系统）。
3. **隐私与密级**：涉及客户商业数据，建议加 HTTPS（免费平台自带）+ 访问日志留存。
4. **GTIN 合规**：正式申报用 GS1 分配的厂商识别代码生成，不要长期用随机码。
5. **字段扩展**：欧盟 DPP 细则仍在演进，字段可随时在 `data/db.json` / 后台表单里增补，公开页会自动渲染已填字段。
