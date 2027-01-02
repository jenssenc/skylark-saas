/** 仅标识原建单资格裁定。普通冲突、授权变化、读失败和超时不能作为资格拒绝的凭据。 */
import { ConflictException } from "@nestjs/common";

export class OrderQualificationRefusal extends ConflictException {}
