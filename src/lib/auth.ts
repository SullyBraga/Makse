import NextAuth from 'next-auth'
import Credentials from 'next-auth/providers/credentials'
import { prisma } from '@/lib/prisma'
import bcrypt from 'bcryptjs'

export const { handlers, auth, signIn, signOut } = NextAuth({
  trustHost: true,
  // Aceita tanto AUTH_SECRET (Next-Auth v5) quanto NEXTAUTH_SECRET (v4 legado)
  secret: process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? 'MinhaChaveSecretaMakse2026!@',
  session: { strategy: 'jwt' },
  pages: { signIn: '/login' },
  providers: [
    Credentials({
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null

        try {
          const rawEmail = (credentials.email as string).trim()
          const normalizedEmail = rawEmail.toLowerCase()
          let user = await prisma.user.findUnique({
            where: { email: normalizedEmail },
            include: { discountTable: true },
          })
          if (!user && rawEmail !== normalizedEmail) {
            user = await prisma.user.findUnique({
              where: { email: rawEmail },
              include: { discountTable: true },
            })
          }
          if (!user) return null

          const valid = await bcrypt.compare(
            credentials.password as string,
            user.passwordHash
          )
          if (!valid) return null

          return {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            discountPct: user.discountTable?.percentage ?? 0,
          }
        } catch (error) {
          console.error("Auth Database Error:", error)
          return null
        }
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.role = (user as any).role
        token.discountPct = (user as any).discountPct ?? 0
      } else if (token.sub) {
        try {
          const dbUser = await prisma.user.findUnique({
            where: { id: token.sub as string },
            select: { role: true, discountTable: { select: { percentage: true } } },
          })
          if (dbUser) {
            token.role = dbUser.role
            token.discountPct = dbUser.discountTable?.percentage ?? 0
          }
        } catch (e) {
          console.error('[auth jwt refresh error]', e)
        }
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        ;(session.user as any).id = token.sub
        ;(session.user as any).role = token.role
        ;(session.user as any).discountPct = token.discountPct ?? 0
      }
      return session
    },
  },
})
