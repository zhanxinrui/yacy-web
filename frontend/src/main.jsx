import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ConfigProvider, theme } from 'antd';
import App from './App.jsx';
import './styles/global.css';

ReactDOM.createRoot(document.getElementById('root')).render(
    <ConfigProvider
        theme={{
            algorithm: theme.defaultAlgorithm,
            token: {
                colorPrimary: '#5090d0',
                colorInfo: '#5090d0',
                borderRadius: 4
            }
        }}
    >
        <BrowserRouter>
            <App />
        </BrowserRouter>
    </ConfigProvider>
);
