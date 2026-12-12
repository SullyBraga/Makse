import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'

async function requireSeller() {
  const session = await auth()
  const role = (session?.user as any)?.role
  if (!session || !['ADMIN', 'VENDEDOR'].includes(role)) return null
  return session
}

// POST /api/admin/sales — register a sale (seller flow, no payment gateway)
export async function POST(req: NextRequest) {
  const session = await requireSeller()
  if (!session) return NextResponse.json({ error: 'Não autorizado' }, { status: 403 })

  try {
    const body = await req.json()
    const {
      customerId,
      customerName,
      customerEmail,
      customerCpf,
      customerPhone,
      customerAddress,
      saveCustomer,
      items,
      paymentMethod,
      note,
      status,
      deliveryStatus,
      deliveryDate,
      deductStock,
    } = body

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'O pedido deve ter ao menos um item' }, { status: 400 })
    }

    const parsedItems = items.map((i: any) => ({
      productId: i.productId || null,
      kitId: i.kitId || null,
      variantId: i.variantId || null,
      quantity: Math.max(1, parseInt(String(i.quantity), 10) || 1),
      unitPrice: Number.isFinite(parseFloat(String(i.unitPrice))) ? parseFloat(String(i.unitPrice)) : 0,
    }))

    const sellerId = (session.user as any)?.id as string
    const total = parsedItems.reduce((sum: number, i: any) => sum + (i.unitPrice * i.quantity), 0)
    const finalCustomerId = (customerId && !customerId.startsWith('order-client-')) ? customerId : null

    const parsedDeliveryDate = deliveryDate && !isNaN(Date.parse(deliveryDate)) ? new Date(deliveryDate) : null

    // Separar financeiro de estoque:
    // Se deductStock for explicitamente informado, respeita.
    // Senão, só deduz estoque se o status de entrega for ENVIADO ou ENTREGUE.
    // Pré-venda e entrega pendente NÃO debitam estoque por padrão.
    const shouldDeduct = deductStock !== undefined
      ? Boolean(deductStock)
      : ['ENVIADO', 'ENTREGUE'].includes(deliveryStatus)

    const order = await prisma.$transaction(async (tx) => {
      let userId = finalCustomerId || sellerId

      // Se é cliente avulso e o vendedor marcou para salvar no cadastro de usuários
      if (!finalCustomerId && saveCustomer && customerName && String(customerName).trim()) {
        const cleanName = String(customerName).trim()
        const cleanPhone = customerPhone ? String(customerPhone).trim() : null
        const cleanCpf = customerCpf ? String(customerCpf).trim() : null
        const cleanAddress = customerAddress ? String(customerAddress).trim() : null
        const rawEmail = customerEmail ? String(customerEmail).trim().toLowerCase() : ''

        let matchedUser = null
        if (rawEmail) {
          matchedUser = await tx.user.findUnique({ where: { email: rawEmail } })
        }

        if (matchedUser) {
          // Atualiza telefone/CPF se estavam vazios
          if ((!matchedUser.phone && cleanPhone) || (!matchedUser.cpf && cleanCpf)) {
            await tx.user.update({
              where: { id: matchedUser.id },
              data: {
                ...(cleanPhone && !matchedUser.phone ? { phone: cleanPhone } : {}),
                ...(cleanCpf && !matchedUser.cpf ? { cpf: cleanCpf } : {}),
              },
            })
          }
          userId = matchedUser.id
        } else {
          const generatedEmail = rawEmail || `cliente.${Date.now()}.${crypto.randomBytes(3).toString('hex')}@makse.local`
          const randomPwd = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10)
          const createdUser = await tx.user.create({
            data: {
              name: cleanName,
              email: generatedEmail,
              phone: cleanPhone,
              cpf: cleanCpf,
              passwordHash: randomPwd,
              role: 'CLIENTE_FINAL',
            },
          })

          if (cleanAddress) {
            await tx.address.create({
              data: {
                userId: createdUser.id,
                street: cleanAddress,
                number: '',
                city: '',
                state: '',
                zipCode: '',
                isDefault: true,
              },
            })
          }

          userId = createdUser.id
        }
      }

      const created = await tx.order.create({
        data: {
          userId,
          sellerId,
          status: status || 'PAGO',
          deliveryStatus: deliveryStatus || 'PENDENTE',
          deliveryDate: parsedDeliveryDate,
          stockDeducted: shouldDeduct,
          total,
          paymentMethod: paymentMethod || 'OUTRO',
          sellerNote: note || null,
          customerName: customerName ? String(customerName).trim() : null,
          customerCpf: customerCpf || null,
          customerPhone: customerPhone || null,
          customerAddress: customerAddress || null,
          items: {
            create: parsedItems,
          },
        },
        include: { items: true },
      })

      // Deduz estoque APENAS se shouldDeduct for true (separação financeiro x estoque / pré-venda)
      if (shouldDeduct) {
        for (const item of parsedItems) {
          let targetVariantId = item.variantId
          if (!targetVariantId && item.productId) {
            const firstVariant = await tx.productVariant.findFirst({
              where: { productId: item.productId },
              orderBy: { id: 'asc' },
            })
            if (firstVariant) {
              targetVariantId = firstVariant.id
            }
          }

          if (targetVariantId) {
            await tx.productVariant.update({
              where: { id: targetVariantId },
              data: { stock: { decrement: item.quantity } },
            })
          } else if (item.kitId) {
            // Deduct stock for each product in the kit
            const kitItems = await tx.kitItem.findMany({ where: { kitId: item.kitId } })
            for (const ki of kitItems) {
              let targetKitVariantId = ki.variantId
              if (!targetKitVariantId && ki.productId) {
                const firstVar = await tx.productVariant.findFirst({
                  where: { productId: ki.productId },
                  orderBy: { id: 'asc' },
                })
                if (firstVar) {
                  targetKitVariantId = firstVar.id
                }
              }

              if (targetKitVariantId) {
                await tx.productVariant.update({
                  where: { id: targetKitVariantId },
                  data: { stock: { decrement: ki.quantity * item.quantity } },
                })
              }
            }
          }
        }
      }

      return created
    }, { timeout: 20000 })

    // Gerar código de rastreamento automaticamente para a venda manual (status é PAGO)
    try {
      const { generateShippingLabel } = await import('@/lib/shipping')
      await generateShippingLabel(order.id)
    } catch (shipErr) {
      console.error('[sales POST] Erro ao gerar etiqueta de envio:', shipErr)
    }

    return NextResponse.json(order, { status: 201 })
  } catch (err) {
    console.error('[sales POST]', err)
    return NextResponse.json({ error: 'Erro interno' }, { status: 500 })
  }
}

// GET /api/admin/sales — list sales registered by sellers
export async function GET() {
  const session = await requireSeller()
  if (!session) return NextResponse.json({ error: 'Não autorizado' }, { status: 403 })

  const role = (session.user as any)?.role
  const sellerId = (session.user as any)?.id

  const orders = await prisma.order.findMany({
    where: {
      sellerId: { not: null },
      ...(role === 'VENDEDOR' && { sellerId }),
    },
    orderBy: { createdAt: 'desc' },
    include: {
      user: { select: { name: true, email: true } },
      seller: { select: { name: true } },
      items: {
        include: {
          product: { select: { name: true } },
          kit: { select: { name: true } },
        },
      },
    },
  })

  return NextResponse.json(orders)
}
