// src/components/LanguageSwitcher.jsx
// 语言切换下拉组件
import React from 'react';
import { Dropdown, Button, Space } from 'antd';
import { GlobalOutlined, DownOutlined, CheckOutlined } from '@ant-design/icons';
import { useTranslation } from '../hooks/useTranslation.js';
import { SUPPORTED_LANGUAGES } from '../i18n/index.js';

export default function LanguageSwitcher({ size = 'middle', type = 'text' }) {
    const { locale, setLocale } = useTranslation();

    const items = SUPPORTED_LANGUAGES.map((lang) => ({
        key: lang.code,
        label: (
            <Space>
                <span>{lang.flag}</span>
                <span>{lang.nativeName}</span>
                {locale === lang.code && <CheckOutlined style={{ color: '#5090d0' }} />}
            </Space>
        ),
        onClick: () => setLocale(lang.code),
    }));

    const current = SUPPORTED_LANGUAGES.find((l) => l.code === locale) || SUPPORTED_LANGUAGES[0];

    // 暗色 header 场景下使用浅色文字
    const isOnDark = type === 'text' || type === 'link';

    return (
        <Dropdown
            menu={{ items, selectedKeys: [locale] }}
            trigger={['click']}
            placement="bottomRight"
        >
            <Button
                type={type}
                size={size}
                icon={<GlobalOutlined />}
                style={isOnDark ? { color: 'white', borderColor: 'rgba(255,255,255,0.3)' } : undefined}
            >
                <Space size={4}>
                    <span>{current.flag}</span>
                    <span>{current.nativeName}</span>
                    <DownOutlined style={{ fontSize: 10 }} />
                </Space>
            </Button>
        </Dropdown>
    );
}