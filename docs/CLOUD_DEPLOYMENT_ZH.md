# 平台A V0.8 云部署

当前发布目录为 `releases/v08-dynamic-modeling-905`。提供905节点动态建模、草稿审核与应用、局部修改、模型导出和历史案例。

## GitHub 与 Render

- 公开仓库：https://github.com/zxcgzx/dali-grid-platform
- 公开网站：https://dali-grid-platform.onrender.com/
- 免费 Python Web Service，配置见根目录 `render.yaml`。
- 构建：`pip install -r requirements.txt`。
- 启动：`python releases/v08-dynamic-modeling-905/serve_cloud.py`。
- 健康检查：`/healthz`，版本应为 `0.8.0-dynamic-905`。

更新现有服务时，同时核对 Render 控制台的启动命令；更改 YAML 不一定会修改既有服务设置。部署 main 最新提交，等待 Live，再检查网站。
Render 自动提供域名与端口。其他平台需设置 HTTPS 来源 `DALI_PUBLIC_URL` 和 `PORT`。网站凭链接访问。

## API 与数据

本地规则模式无需API。模型API和独立求解器需另行配置，外部服务可能收费。网关只允许 `DALI_API_ALLOWED_HOSTS` 中的公开 HTTPS 主机（英文逗号分隔）；默认留空，不转发请求。访客使用自己的密钥，不配置共享服务端密钥。
原始工程 `data/source/` 与压缩包只保留本机，不提交公开仓库。运行数据及历史结果随版本部署。历史案例不是本次重新求解的结果；网页服务器不直接执行优化求解。

免费实例有休眠、资源和用量限制，适合小范围演示。模型构建检查同一时间仅允许一个请求，忙时稍后重试。服务重启后请刷新页面更新会话令牌。工作内容通过浏览器保存或导出，不提供云端持久化用户数据库。

## 本地回归验证

```sh
python releases/v08-dynamic-modeling-905/tests/test_engine.py
python -m unittest discover -s releases/v08-dynamic-modeling-905/tests -p test_dynamic_modeling.py -v
node --test releases/v08-dynamic-modeling-905/tests/test_dynamic_modeling.mjs
```

Windows 前端测试可设置 `PYTHON=python` 和 `PYTHONUTF8=1`。引擎回归中的原始包完整性检查需要本机保留 `data/source/`。
