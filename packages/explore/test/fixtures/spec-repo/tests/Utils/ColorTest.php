<?php

class ColorTest
{
    public function testHex(): void
    {
        $this->assertSame('#fff', Color::hex(255));
    }
}
