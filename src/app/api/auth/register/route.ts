import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { auth } from '@/lib/auth'
import bcrypt from 'bcryptjs'

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const { name, email, password, phone, cpf, type,
            // cliente
            street, number, complement, state, zipCode,
            // profissional or both
            salonName, city, cnpj, salonAddress, instagram } = body

    if (!name || !email || !password) {
      return NextResponse.json({ error: 'Campos obrigatórios ausentes' }, { status: 400 })
    }

    const normalizedEmail = String(email).trim().toLowerCase()
    const cleanName = String(name).trim()
    const cleanPhone = phone ? String(phone).trim() : null
    const cleanCpf = cpf ? String(cpf).trim() : null

    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } })
    if (existing) {
      return NextResponse.json({ error: 'E-mail já cadastrado' }, { status: 409 })
    }

    const passwordHash = await bcrypt.hash(password, 12)

    if (type === 'vendedor') {
      const session = await auth()
      if (!session || (session.user as any)?.role !== 'ADMIN') {
        return NextResponse.json({ error: 'Apenas administradores podem criar contas de vendedor.' }, { status: 403 })
      }
      const user = await prisma.user.create({
        data: { name: cleanName, email: normalizedEmail, phone: cleanPhone, passwordHash, role: 'VENDEDOR' },
      })
      return NextResponse.json(
        { id: user.id, name: user.name, email: user.email, type: 'vendedor' },
        { status: 201 }
      )
    }

    if (type === 'professional') {
      if (!salonName || !city || !instagram) {
        return NextResponse.json({ error: 'Nome do salão, cidade e rede social são obrigatórios.' }, { status: 400 })
      }

      const user = await prisma.user.create({
        data: { name: cleanName, email: normalizedEmail, phone: cleanPhone, cpf: cnpj ? String(cnpj).trim() : cleanCpf, passwordHash, role: 'PENDENTE' },
      })

      await prisma.professionalRequest.create({
        data: {
          userId:      user.id,
          salonName:   String(salonName).trim(),
          city:        String(city).trim(),
          phone:       cleanPhone || '',
          cnpj:        cnpj ? String(cnpj).trim() : null,
          salonAddress: salonAddress ? String(salonAddress).trim() : null,
          instagram:   instagram ? String(instagram).trim() : null,
        },
      })

      return NextResponse.json(
        { id: user.id, name: user.name, email: user.email, type: 'professional' },
        { status: 201 }
      )
    } else {
      // Cliente final
      const user = await prisma.user.create({
        data: { name: cleanName, email: normalizedEmail, phone: cleanPhone, cpf: cleanCpf, passwordHash, role: 'CLIENTE_FINAL' },
      })

      // Salvar endereço se fornecido
      if (street || city || state || zipCode) {
        await prisma.address.create({
          data: {
            userId:  user.id,
            street:  street || '',
            number:  number || '',
            complement: complement || null,
            city:    city || '',
            state:   state || '',
            zipCode: zipCode || '',
            isDefault: true,
          },
        })
      }

      return NextResponse.json(
        { id: user.id, name: user.name, email: user.email, type: 'client' },
        { status: 201 }
      )
    }
  } catch (err) {
    console.error('[register]', err)
    return NextResponse.json({ error: 'Erro interno do servidor' }, { status: 500 })
  }
}
