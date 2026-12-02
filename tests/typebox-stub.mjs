// typebox 桩：node --test 独立运行时无法解析 pi 安装内的 typebox 包。
// 只覆盖 ask-sudo.ts 注册工具时用到的 API 面；pi 自身加载扩展时用的是真实 typebox。
export const Type = {
	Object: (properties) => ({ type: 'object', properties }),
	String: (options = {}) => ({ type: 'string', ...options }),
	Array: (options = {}) => ({ type: 'array', ...options }),
};
