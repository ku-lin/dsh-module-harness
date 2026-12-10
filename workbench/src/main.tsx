import { mount } from './mount'
import './index.css'

const el = document.getElementById('root')
if (el) mount(el, 'dev')
