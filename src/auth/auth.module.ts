import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessTokenGuard } from './access-token.guard.js';
import { AuthCleanupService } from './auth-cleanup.service.js';
import { AuthController } from './auth.controller.js';
import { AppleIdentity } from './apple-identity.js';
import { AuthService } from './auth.service.js';
import { GoogleIdentity } from './google-identity.js';
import { OriginGuard } from './origin.guard.js';
import { AuthenticaOtpDelivery, ConsoleOtpDelivery, OtpDelivery } from './otp-delivery.js';
import { OtpService } from './otp.service.js';
import { LeakedPasswordChecker, PasswordService } from './password.service.js';
import { StaffAuthController } from './staff-auth.controller.js';
import { StaffAuthService } from './staff-auth.service.js';
import { ConsoleStaffMailer, SmtpStaffMailer, StaffMailer } from './staff-mailer.js';
import { TokensService } from './tokens.service.js';

@Module({
  controllers: [AuthController, StaffAuthController],
  providers: [
    AuthService,
    GoogleIdentity,
    AppleIdentity,
    OtpService,
    TokensService,
    AccessTokenGuard,
    OriginGuard,
    AuthCleanupService,
    LeakedPasswordChecker,
    PasswordService,
    StaffAuthService,
    {
      provide: OtpDelivery,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        config.get('OTP_DELIVERY') === 'authentica' ? new AuthenticaOtpDelivery(config) : new ConsoleOtpDelivery(),
    },
    {
      provide: StaffMailer,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => (config.get('MAIL_DELIVERY') === 'smtp' ? new SmtpStaffMailer(config) : new ConsoleStaffMailer()),
    },
  ],
  exports: [AccessTokenGuard, OriginGuard, TokensService, StaffAuthService, AppleIdentity],
})
export class AuthModule {}
