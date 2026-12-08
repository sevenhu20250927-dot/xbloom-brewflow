# 微信共享工作室数据

本函数服务于 Seven 和受邀品饮者共用同一豆单、订单和杯次。单手机使用时，前端以微信用户文件存储记录。配置 cloudEnv 并开启 useSharedWorkspace 后，制作台和点单端都读写所选环境，首次使用是空工作室；切换环境不会迁移已有本地库存。

在微信开发者工具关联云环境，创建文档集合 `coffee_records`，把客户端读写规则设为 `{"read":false,"write":false}`（仅由云函数读写）。创建 `kind` 升序、`_id` 升序组合索引供清单查询使用。为云函数配置 `COFFEE_OPERATOR_OPENID` 与 `COFFEE_GUEST_OPENID`，分别绑定同一小程序下两位成员的 OpenID，身份由 `cloud.getWXContext()` 核对。随后在工具里将 `coffee` 上传并云端安装依赖，并填写前端的 cloudEnv。OpenID 可由管理员从自己小程序的已鉴权会话核对；不要将 ID 写入版本库。

`beans` 存库存，`orders` 引用人和豆子，`recipes` 每次保存产生单独版本，`brews` 关联订单及配方，`feedback` 用杯次和人的组合标识保存，`experiences` 关联来源杯。库存、杯次结果、订单状态的更新在同一事务内提交。同一杯补记实际耗豆时只扣一次。高频采样分块保存，上传失败时可重试同一杯的保存，结算结果保留。来客可读取可点豆单、本人订单与相关杯次，可在相关杯次写个人反馈。

`domain.js` 与 `../../miniprogram/lib/local-store.js` 字节相同。两个微信部署根目录独立上传，改业务规则时同步这两个文件，确保两种运行方式使用同一份规则。
