<script setup>
import ChatWidget from './components/ChatWidget.vue'
import AdminView from './views/AdminView.vue'
import LoginView from './views/LoginView.vue'
import { API_BASE } from './apiBase.js'

// 兼容子路径部署：/ai/login、/ai/admin 与根路径 /login、/admin 都能识别
const path = location.pathname.startsWith(API_BASE) && API_BASE
  ? location.pathname.slice(API_BASE.length)
  : location.pathname
const login = path.startsWith('/login') || path === '/login'
const admin = path.startsWith('/admin') || path === '/admin'
</script>

<template>
  <LoginView v-if="login" />
  <AdminView v-else-if="admin" />
  <ChatWidget v-else />
</template>
