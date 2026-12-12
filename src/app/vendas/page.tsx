import { redirect } from 'next/navigation'

// Página antiga de vendas: redireciona para o painel atual
export default function VendasLegacyRedirect() {
  redirect('/admin/vendas')
}
