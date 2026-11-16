import { lazy } from 'react';
import {
  ApiOutlined,
  CodeOutlined,
  DiffOutlined,
  FileTextOutlined,
  FilePdfOutlined,
  NodeIndexOutlined,
} from '@ant-design/icons';
import NumboxIcon from '../tools/numbox/NumboxIcon';
import type { ToolMeta } from '../types/tool';

const tools: ToolMeta[] = [
  {
    id: 'terminal',
    name: 'Terminal',
    icon: <CodeOutlined />,
    component: lazy(() => import('../tools/terminal/index.tsx')),
  },
  {
    id: 'api-debug',
    name: 'API Debug',
    icon: <ApiOutlined />,
    component: lazy(() => import('../tools/api-debug/index.tsx')),
  },
  {
    id: 'json-formatter',
    name: 'JSON',
    icon: <NodeIndexOutlined />,
    component: lazy(() => import('../tools/json-formatter/index.tsx')),
  },
  {
    id: 'numbox',
    name: 'Numbox',
    icon: <NumboxIcon />,
    component: lazy(() => import('../tools/numbox/index.tsx')),
  },
  {
    id: 'text-diff',
    name: 'DIFF',
    icon: <DiffOutlined />,
    component: lazy(() => import('../tools/text-diff/index.tsx')),
  },
  {
    id: 'notepad',
    name: 'Notepad',
    icon: <FileTextOutlined />,
    component: lazy(() => import('../tools/notepad/index.tsx')),
  },
  {
    id: 'img-to-pdf',
    name: 'Image to PDF',
    icon: <FilePdfOutlined />,
    component: lazy(() => import('../tools/img-to-pdf/index.tsx')),
  },
];

export default tools;
