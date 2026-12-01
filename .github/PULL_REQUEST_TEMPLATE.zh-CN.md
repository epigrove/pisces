中文 | [English](./PULL_REQUEST_TEMPLATE.md)

## 摘要

说明这个 PR 解决的问题和最终行为。

## 改动范围

- 涉及的包或文档：
- 是否改变配置、数据格式、路由或插件 id：
- 是否需要迁移或重启：

## 改一处查一圈

- [ ] 我搜索了旧包名、旧路由、旧术语和旧行为的全部引用。
- [ ] 包名、插件 id、客户端模块 id、`dsh.pisces` 元数据和 `cordis.patch.yml` 保持一致。
- [ ] 跨包 import 使用包名，没有新增部署机器绝对路径或手工软链。
- [ ] README/docs/examples 与实际代码一致；新增或删除插件时更新了完整清单。

## 验证

- [ ] `./install.sh`
- [ ] `node examples/walkthrough.mjs`
- [ ] `git diff --check`
- [ ] 所有改动的 `package.json` 可被 `JSON.parse` 解析
- [ ] 新增/修改行为有测试覆盖，或在下文说明为什么暂时不能补

验证输出或手工步骤：

```text

```

## 风险与回滚

说明兼容性、数据风险、安全影响和回滚方式。

## 隐私检查

- [ ] 未提交真实用户数据、日志、openid、昵称、聊天记录或凭据。
- [ ] 示例和测试只使用占位数据。
