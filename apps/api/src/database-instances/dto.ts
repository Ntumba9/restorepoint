import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class RegisterDatabaseInstanceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  @Matches(/^[a-z0-9][a-z0-9-]*$/, {
    message: 'name must be lowercase letters, digits and hyphens',
  })
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(253)
  host!: string;

  @IsInt()
  @Min(1)
  @Max(65535)
  port!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(63)
  databaseName!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(63)
  username!: string;

  /** Used once for the connection check, then stored in the secret store. Never persisted in the platform database. */
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  password!: string;

  @IsString()
  @IsIn(['disable', 'require', 'verify-full'])
  sslMode!: string;

  @IsString()
  @IsIn(['production', 'staging', 'development', 'unspecified'])
  environmentTag!: string;
}
